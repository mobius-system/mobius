/*
 * extension-guest-agent.ts — orchestration for extension guest agents.
 *
 * Hard gate: only docker isolation mode (`USER_ISOLATION_METHOD=docker`) with a
 * healthy sandbox image may create guest agents; every other mode fails closed.
 * Identity: logged-in users map to a stable per-project guest profile; anonymous
 * visitors (open='everyone') receive a signed guest token bound to a guest_uuid.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { v4 as uuid } from 'uuid';
import jwt from 'jsonwebtoken';
import { db } from '../../db';
import { JWT_SECRET } from '../config';
import { Users } from '../repositories/users';
import { Issues } from '../repositories/issues';
import { Sessions } from '../repositories/sessions';
import { ExtensionGuestRepo } from '../repositories/extension-guest';
import { effectiveProjectRole } from './access-control';
import {
  ensureGuestDirectories, getExtensionProject, getExtensionProjectByName,
  getGuestConfig, renderGuestPrompt, resolveGuestPaths,
  virtualUsernameFor, GUEST_UUID_RE,
} from './extension-guest-config';
import { resolveGuestModelForRole } from './extension-guest-models';
import { getGateDecision } from './extension-guest-billing';
import { requireNutshellAIConfigGrant, verifiedNutshellAISubject } from './non-admin-model-provider';
import { assertGuestContainerAvailable } from './user-isolation-for-ext/container';
import { runSessionMessage } from './session-message-runner';
import { computeSessionRuntimeStatus } from '../utils/session-runtime-status';
import { authenticatedUserForToken, extractCookieToken } from '../middleware/auth';
import { MOBIUS_KIND } from './mobius-kinds';

const GUEST_TOKEN_TYP = 'ext_guest';
const MAX_INPUT_LEN = 12000;

/* Build an Error carrying HTTP status and optional machine-readable code. */
function httpError(message: string, status = 400, code?: string): any {
  const err = new Error(message) as any;
  err.status = status;
  if (code) err.code = code;
  return err;
}

/*
 * Fail-closed availability gate: guest agents require docker isolation mode.
 */
export function assertGuestAgentAvailable(): void {
  assertGuestContainerAvailable();
}

/* Hex SHA-256 digest helper for guest token hashes. */
function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/* Sign a guest JWT bound to one guest_uuid and project id. */
function signGuestToken(guestUuid: string, projectId: string): string {
  return jwt.sign({ typ: GUEST_TOKEN_TYP, guest_uuid: guestUuid, project_id: projectId }, JWT_SECRET, { expiresIn: '30d' });
}

/* Verify a guest token signature/type and return its binding, or null. */
function verifyGuestToken(token: string): { guest_uuid: string; project_id: string } | null {
  try {
    const payload = jwt.verify(token, JWT_SECRET) as any;
    if (!payload || payload.typ !== GUEST_TOKEN_TYP) return null;
    if (!GUEST_UUID_RE.test(String(payload.guest_uuid || ''))) return null;
    if (!payload.project_id) return null;
    return { guest_uuid: String(payload.guest_uuid), project_id: String(payload.project_id) };
  } catch {
    return null;
  }
}

/* Optionally resolve the logged-in Mobius user from the Authorization header. */
function optionalAuthUser(req: any): any | null {
  return req?.user || authenticatedUserForToken(String(req?.headers?.authorization || '').replace(/^Bearer\s+/i, '').trim()
    || (typeof req?.query?.token === 'string' ? req.query.token : '') || extractCookieToken(req));
}

/* Read the guest token from the x-guest-token header or request body. */
function guestTokenFromRequest(req: any, body?: any): string {
  const header = req?.headers?.['x-guest-token'];
  if (typeof header === 'string' && header.trim()) return header.trim();
  const bearer = String(req?.headers?.authorization || '').replace(/^Bearer\s+/i, '');
  if (verifyGuestToken(bearer)) return bearer;
  if (typeof req?.query?.token === 'string' && verifyGuestToken(req.query.token)) return req.query.token;
  const b = body || req?.body || {};
  return typeof b.guest_token === 'string' ? b.guest_token.trim() : '';
}

export function isExtensionGuestRequest(req: any): boolean {
  const header = req?.headers?.['x-guest-token'];
  if (typeof header === 'string' && header.length > 0) return true;
  const bearer = String(req?.headers?.authorization || '').replace(/^Bearer\s+/i, '');
  const tokens = [bearer];
  try {
    const query = new URL(req.originalUrl || req.url || '/', 'http://localhost').searchParams;
    tokens.push(...query.getAll('token'));
  } catch { /* malformed URL */ }
  for (const match of String(req.headers?.cookie || '').matchAll(/(?:^|;\s*)cc-token=([^;]+)/g)) {
    try { tokens.push(decodeURIComponent(match[1])); } catch { /* malformed cookie */ }
  }
  // 登录账号即使在某拓展项目中是 none/访客身份，也仍是正常 Mobius 用户：项目访问权限由
  // effectiveProjectRole 按项目判定，不应因单个项目的访客成员身份被全局限制到只能调拓展接口。
  // A logged-in account with a none/guest membership in one extension project is still a normal
  // Mobius user; per-project effectiveProjectRole governs project access, so only anonymous
  // guest tokens are treated as extension-only requests here.
  return tokens.some(token => !!token && verifyGuestToken(token));
}

/* Find or create the reserved virtual-user-<projectId> account for a project. */
function ensureVirtualUser(project: any): any {
  const username = virtualUsernameFor(project.id);
  const existing = db.prepare('SELECT * FROM users WHERE lower(username) = lower(?)').get(username) as any;
  if (existing) {
    if (existing.role !== 'user') db.prepare("UPDATE users SET role = 'user' WHERE id = ?").run(existing.id);
    return Users.findById(existing.id) as any;
  }
  const config = getGuestConfig(project);
  const paths = resolveGuestPaths(String(project.extension_name), '00000000-0000-4000-8000-000000000000', config);
  fs.mkdirSync(paths.virtualUserHome, { recursive: true });
  try { db.prepare("INSERT OR IGNORE INTO user_groups (id, name, description) VALUES ('default', '默认组', '')").run(); } catch { /* ignore */ }
  const id = uuid();
  db.prepare(`INSERT INTO users (id, username, display_name, password_hash, role, work_dir, group_id)
    VALUES (?, ?, ?, ?, 'user', ?, 'default')`).run(
    id, username, `访客(${project.name || project.extension_name || project.id})`, '', paths.virtualUserHome,
  );
  try { db.prepare(`INSERT OR IGNORE INTO user_preferences (user_id) VALUES (?)`).run(id); } catch { /* optional */ }
  return Users.findById(id) as any;
}

function hasExplicitExtensionGuestMembership(projectId: string, userId: string): boolean {
  return !!db.prepare("SELECT 1 FROM project_memberships WHERE project_id = ? AND user_id = ? AND role = 'none'")
    .get(projectId, userId);
}

/* Enforce the open mode and resolve/issue the requesting guest's profile + token. */
function resolveGuestIdentity(req: any, project: any, config: any, body: any, opts: { create: boolean }): {
  profile: any; guestToken: string | null; user: any | null;
} {
  const user = optionalAuthUser(req);
  const open = config.open || 'developers';
  if (open === 'developers') {
    if (!user) throw httpError('该拓展仅对登录的项目开发者开放', 401, 'GUEST_LOGIN_REQUIRED');
    const role = effectiveProjectRole(user, project);
    if (user.role !== 'admin' && role !== 'owner' && role !== 'developer' && !hasExplicitExtensionGuestMembership(project.id, user.id)) {
      throw httpError('当前账号没有该拓展项目的访问权限', 403, 'GUEST_FORBIDDEN');
    }
  } else if (open === 'guests') {
    if (!user) throw httpError('请先登录后使用访客 Agent', 401, 'GUEST_LOGIN_REQUIRED');
  } else if (open !== 'everyone') {
    throw httpError('访客 Agent 未开放', 403, 'GUEST_CLOSED');
  }

  if (user) {
    const existing = ExtensionGuestRepo.findProfileForUser(project.id, user.id);
    if (existing) {
      if (existing.status !== 'active') throw httpError('访客已禁用', 403, 'GUEST_FORBIDDEN');
      ExtensionGuestRepo.touchProfile(existing.guest_uuid);
      return { profile: existing, guestToken: null, user };
    }
    if (!opts.create) throw httpError('guest profile not found', 404, 'GUEST_PROFILE_NOT_FOUND');
    const guestUuid = uuid();
    const token = signGuestToken(guestUuid, project.id);
    const profile = ExtensionGuestRepo.createProfile({
      guest_uuid: guestUuid,
      project_id: project.id,
      user_id: user.id,
      token_hash: sha256(token),
      display_name: user.display_name || user.username || null,
    });
    return { profile, guestToken: token, user };
  }

  // 匿名路径 (open=everyone): 校验 guest token, 首次创建时签发新的 token
  // Anonymous path: require a valid guest token, or issue one on first creation
  const token = guestTokenFromRequest(req, body);
  if (token) {
    const decoded = verifyGuestToken(token);
    if (!decoded || decoded.project_id !== project.id) throw httpError('guest token 无效', 401, 'GUEST_TOKEN_INVALID');
    const profile = ExtensionGuestRepo.getProfile(decoded.guest_uuid);
    if (!profile || profile.project_id !== project.id || profile.status !== 'active') throw httpError('guest 不存在或已禁用', 401, 'GUEST_TOKEN_INVALID');
    if (profile.token_hash !== sha256(token)) throw httpError('guest token 已失效', 401, 'GUEST_TOKEN_INVALID');
    ExtensionGuestRepo.touchProfile(profile.guest_uuid);
    return { profile, guestToken: null, user: null };
  }
  if (!opts.create) throw httpError('需要 guest token', 401, 'GUEST_TOKEN_REQUIRED');
  const guestUuid = uuid();
  const newToken = signGuestToken(guestUuid, project.id);
  const profile = ExtensionGuestRepo.createProfile({
    guest_uuid: guestUuid,
    project_id: project.id,
    token_hash: sha256(newToken),
    display_name: '访客',
  });
  return { profile, guestToken: newToken, user: null };
}

export function requireExtensionAccess(req: any, extensionName: unknown) {
  const user = req.user || optionalAuthUser(req);
  const token = guestTokenFromRequest(req);
  if (!user && !verifyGuestToken(token)) throw httpError('未登录', 401);
  if (typeof extensionName !== 'string' || !extensionName.trim()) throw httpError('extension_name 必填', 400);
  const project = getExtensionProjectByName(extensionName);
  if (!project || project.disabled) throw httpError('未找到该拓展项目', 404);
  const config = getGuestConfig(project);
  if (user) {
    const role = effectiveProjectRole(user, project);
    if (config.open === 'developers' && user.role !== 'admin' && role !== 'owner' && role !== 'developer' && !hasExplicitExtensionGuestMembership(project.id, user.id)) {
      throw httpError('当前账号没有该拓展项目的访问权限', 403);
    }
    const profile = ExtensionGuestRepo.findProfileForUser(project.id, user.id);
    if (profile && profile.status !== 'active') throw httpError('访客已禁用', 403);
    return { user, profile, project, config };
  }
  const { profile } = resolveGuestIdentity(req, project, config, undefined, { create: false });
  return { user: null, profile, project, config };
}

export function ensureExtensionGuestProfile(req: any, project: any, config: any) {
  return resolveGuestIdentity(req, project, config, req.body, { create: true }).profile;
}

/* Recursively list files under the guest output directory with a size/count cap. */
function listOutputFiles(workOut: string): Array<{ name: string; size: number }> {
  const out: Array<{ name: string; size: number }> = [];
  const stack: Array<{ dir: string; rel: string }> = [{ dir: workOut, rel: '' }];
  let guard = 0;
  while (stack.length && guard < 200) {
    guard += 1;
    const cur = stack.pop() as { dir: string; rel: string };
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(cur.dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (ent.name === '.' || ent.name === '..') continue;
      const rel = cur.rel ? `${cur.rel}/${ent.name}` : ent.name;
      const abs = path.join(cur.dir, ent.name);
      if (ent.isDirectory()) {
        if (stack.length + guard < 200) stack.push({ dir: abs, rel });
      } else if (ent.isFile()) {
        try {
          if (out.length < 100) out.push({ name: rel, size: fs.statSync(abs).size });
        } catch { /* skip */ }
      }
    }
  }
  return out;
}

/* Pick and read the displayable answer artifact from work/out. */
function readGuestOutput(workOut: string, requested?: string): { html?: string; text?: string; file?: string; files: Array<{ name: string; size: number }> } {
  try {
    if (fs.realpathSync(workOut) !== path.resolve(workOut)) return { files: [] };
  } catch { return { files: [] }; }
  const files = listOutputFiles(workOut);
  const allowed = files.filter((f) => /\.(html?|md|txt|json)$/i.test(f.name) && f.size <= 1024 * 1024);
  const pick = (requested && allowed.some((f) => f.name === requested))
    ? requested
    : (allowed.find((f) => /(^|\/)answer\.html$/i.test(f.name))?.name
      || allowed.find((f) => /\.html?$/i.test(f.name))?.name
      || allowed.find((f) => /(^|\/)answer\.md$/i.test(f.name))?.name
      || allowed[0]?.name);
  const result: { html?: string; text?: string; file?: string; files: Array<{ name: string; size: number }> } = { files };
  if (!pick) return result;
  const abs = path.resolve(workOut, pick);
  if (!abs.startsWith(path.resolve(workOut) + path.sep)) return result;
  try {
    if (fs.realpathSync(abs) !== abs) return result;
    const file = fs.openSync(abs, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    let content: string;
    try {
      const stat = fs.fstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) return result;
      const data = Buffer.alloc(stat.size);
      content = data.toString('utf8', 0, fs.readSync(file, data, 0, data.length, 0));
    } finally { fs.closeSync(file); }
    result.file = pick;
    if (/\.html?$/i.test(pick)) result.html = content;
    else result.text = content;
  } catch { /* best-effort */ }
  return result;
}

/* Derive the visible guest agent status from runtime state and output files. */
function currentAgentStatus(agent: any, paths: any, output: any): string {
  if (agent.status === 'stopped' || agent.status === 'failed') return agent.status;
  if (agent.status === 'completed') return 'completed';
  try {
    const session = Sessions.findById(agent.session_id) as any;
    if (!session) return agent.status;
    const runtime = computeSessionRuntimeStatus({ session_id: session.session_id, model: session.model }, paths?.storageDir || null);
    if (runtime.failed) return 'failed';
    if (runtime.working) return 'running';
    if (output?.file) return 'completed';
    const s = String(session.agent_status || '');
    if (s === 'failed') return 'failed';
    if (s === 'completed') return 'completed';
    if (agent.status === 'starting') return 'starting';
  } catch { /* fall back to persisted status */ }
  return agent.status;
}

/* Shape a guest agent row for API responses, optionally including output files. */
export function shapeGuestAgent(agent: any, extName: string, config: any, profile: any, includeOutput = true): any {
  const project = getExtensionProject(agent.project_id);
  const paths = resolveGuestPaths(extName, agent.guest_uuid, config, agent.mount_dir);
  const output = includeOutput ? readGuestOutput(paths.workOut) : null;
  const status = currentAgentStatus(agent, paths, output);
  const out: any = {
    id: agent.id,
    guest_uuid: agent.guest_uuid,
    project_id: agent.project_id,
    issue_id: agent.issue_id,
    session_id: agent.session_id,
    model: agent.model,
    // mount_dir 是宿主绝对路径, 没有任何前端消费它, 不回给访客 (paths 仍在本函数内用于读产物).
    // mount_dir is a host absolute path no frontend consumes; keep it out of the guest payload
    // (paths is still used inside this function to read the artifacts).
    status,
    created_at: agent.created_at,
    stopped_at: agent.stopped_at,
    token_in: Number(agent.token_in || 0),
    token_out: Number(agent.token_out || 0),
    error: agent.error || null,
    guest_display_name: profile?.display_name || null,
    project_name: project?.name || null,
  };
  if (includeOutput && output) {
    out.files = output.files;
    if (output.file) out.file = output.file;
    if (output.html !== undefined) out.html = output.html;
    if (output.text !== undefined) out.text = output.text;
  }
  return out;
}

/* Authorize and load one guest agent for a guest owner, project owner/developer, or token holder. */
export function getGuestAgentForRequester(agentId: string, req: any, body?: any): any {
  if (!optionalAuthUser(req) && !verifyGuestToken(guestTokenFromRequest(req, body))) throw httpError('未登录', 401);
  const agent = ExtensionGuestRepo.getAgent(agentId);
  if (!agent) throw httpError('guest agent 不存在', 404);
  const project = getExtensionProject(agent.project_id);
  if (!project?.extension_name) throw httpError('拓展项目不存在', 404);
  const config = getGuestConfig(project);
  requireExtensionAccess(req, project.extension_name);
  const profile = ExtensionGuestRepo.getProfile(agent.guest_uuid);
  if (!profile || profile.status !== 'active') throw httpError('访客会话不存在', 404);
  const user = optionalAuthUser(req);
  const token = guestTokenFromRequest(req, body);
  let allowed = false;
  if (user) allowed = profile.user_id === user.id;
  if (!allowed && token) {
    const decoded = verifyGuestToken(token);
    if (decoded && decoded.guest_uuid === agent.guest_uuid && decoded.project_id === project.id) {
      if (profile && profile.token_hash === sha256(token)) allowed = true;
    }
  }
  if (!allowed) throw httpError('无权查看该 guest agent', 403, 'GUEST_FORBIDDEN');
  return { agent, project, config, profile };
}

/* Return a public-safe capability summary for an extension's guest mode. */
export function getPublicGuestConfig(extName: string, req: any): any {
  const project = getExtensionProjectByName(extName);
  if (!project?.extension_name) throw httpError('未找到该拓展项目', 404);
  const config = getGuestConfig(project);
  const user = optionalAuthUser(req);
  const role = user ? effectiveProjectRole(user, project) : null;
  let available = true;
  let reason = '';
  try { assertGuestAgentAvailable(); } catch (e: any) { available = false; reason = e.message || 'docker 模式不可用'; }
  const canAccess = !user
    ? config.open === 'everyone'
    : (user.role === 'admin' || role === 'owner' || role === 'developer' || config.open === 'guests' || config.open === 'everyone');
  return {
    extension_name: extName,
    available,
    reason,
    enabled: !!config.enabled,
    open: config.open,
    payment_url: config.external_urls?.payment_url || '',
    is_project_member: !!role,
    project_role: role,
    can_use_guest_agent: available && !!config.enabled && canAccess,
    guest_required: available && !!config.enabled && canAccess && !(role === 'owner' || role === 'developer' || role === 'viewer'),
  };
}

/* List recent guest agents owned by the requesting guest identity. */
export async function listGuestAgentsForRequester(extName: string, req: any, body?: any): Promise<any[]> {
  const access = requireExtensionAccess(req, extName);
  if (!access.profile) return [];
  const project = getExtensionProjectByName(extName);
  if (!project?.extension_name) throw httpError('未找到该拓展项目', 404);
  const config = getGuestConfig(project);
  const identity = resolveGuestIdentity(req, project, config, body, { create: false });
  const agents = ExtensionGuestRepo.listAgentsByGuest(identity.profile.guest_uuid, 20);
  return agents.map((a) => shapeGuestAgent(a, String(project.extension_name), config, identity.profile, true));
}

/* Create one guest agent session: gate checks, issue/session setup, prompt input, and agent dispatch. */
export async function createGuestAgent(input: {
  extensionName: string;
  input?: string;
  req: any;
  body?: any;
  prepared?: { content: string; requestId: string };
}): Promise<any> {
  requireExtensionAccess(input.req, input.extensionName);
  assertGuestAgentAvailable();
  const project = getExtensionProjectByName(input.extensionName);
  if (!project?.extension_name) throw httpError('未找到该拓展项目', 404);
  const config = getGuestConfig(project);
  if (!config.enabled) throw httpError('该拓展项目未启用访客 Agent', 403, 'GUEST_DISABLED');
  const billingActor = optionalAuthUser(input.req);
  const nutshellSubject = verifiedNutshellAISubject(billingActor);
  if (nutshellSubject) requireNutshellAIConfigGrant(billingActor);
  const identity = resolveGuestIdentity(input.req, project, config, input.body, { create: true });
  const profile = identity.profile;
  const question = String(input.input ?? input.body?.question ?? '').trim();
  if (question.length > MAX_INPUT_LEN) throw httpError(`输入过长，请控制在 ${MAX_INPUT_LEN} 字以内`, 400);
  if (!question && !config.session_prompt) throw httpError('请输入内容', 400);

  // ✨ 核心：true guest = NutshellAI 登录用户；其他请求者（含 admin）走 admin 字段，禁止托底
  // ✨ Core: true guest means a NutshellAI-authenticated user; all others (including admin) use the admin field, with no fallback
  const guestModelRole = nutshellSubject ? 'true_guest' : 'admin';
  const guestModelField = guestModelRole === 'true_guest' ? 'guest_agent_model_for_true_guest' : 'guest_agent_model_for_admin';
  const modelKey = config[guestModelField];
  if (typeof modelKey !== 'string' || !modelKey.trim()) {
    throw httpError(`该拓展项目未配置 ${guestModelField}`, 400, 'GUEST_MODEL_MISSING');
  }
  const resolvedModel = await resolveGuestModelForRole(guestModelRole, modelKey);

  // 计费闸门预检
  // Pre-check the resource consume gate before creating anything
  const decision = await getGateDecision(config, { projectId: project.id, guestUuid: profile.guest_uuid, userId: identity.user?.id || null });
  if (!decision.allowed_to_use) {
    throw Object.assign(httpError(decision.reason || '当前额度不足，请充值后重试', 402, 'GUEST_QUOTA_EXCEEDED'), {
      payment_url: config.external_urls?.payment_url || '',
    });
  }

  if (config.max_parallel_sessions > 0) {
    const active = ExtensionGuestRepo.listActiveAgents(project.id).filter((row) =>
      row.guest_uuid === profile.guest_uuid && ['starting', 'running'].includes(shapeGuestAgent(row, project.extension_name, config, profile, true).status));
    if (active.length >= config.max_parallel_sessions) throw httpError('已达到访客会话并发上限', 429, 'GUEST_SESSION_LIMIT');
  }

  const sessionId = uuid().replace(/-/g, '').slice(0, 8);
  const basePaths = resolveGuestPaths(String(project.extension_name), profile.guest_uuid, config);
  const paths = resolveGuestPaths(String(project.extension_name), profile.guest_uuid, config, path.join(basePaths.mountDir, 'sessions', sessionId));
  ensureGuestDirectories(paths);
  const virtualUser = ensureVirtualUser(project);

  // 每个 guest 一个 Issue, 标题为 virtual-user-<guestUUID>
  // One Issue per guest, titled virtual-user-<guestUUID>
  const issueTitle = `virtual-user-${profile.guest_uuid}`;
  let issue = Issues.findByProjectAndTitle(project.id, issueTitle);
  if (!issue) {
    const issueId = uuid().replace(/-/g, '').slice(0, 8);
    Issues.insert({
      id: issueId,
      project_id: project.id,
      title: issueTitle,
      description: `拓展访客 Agent: ${profile.guest_uuid}`,
      created_by: virtualUser.id,
      use_worktree: false,
      worktree_branch: '',
    });
    issue = Issues.findByProjectAndTitle(project.id, issueTitle);
  }
  const issueId = String(issue?.id || '');

  const promptTemplate = config.session_prompt || '';
  const renderedPrompt = renderGuestPrompt(promptTemplate, { guestUuid: profile.guest_uuid, paths, question });
  const hasQuestionPlaceholder = /\{\{\s*question\s*\}\}/.test(promptTemplate);
  const content = input.prepared?.content || (hasQuestionPlaceholder ? renderedPrompt : [renderedPrompt, question].filter(Boolean).join('\n\n'));
  if (!content) throw httpError('访客输入为空', 400);

  fs.writeFileSync(path.join(paths.workIn, 'question.txt'), question);
  fs.writeFileSync(path.join(paths.workIn, 'prompt.txt'), content);

  // ✨ 核心：在拓展项目下写入 guest Session 记录
  // ✨ Core: insert the guest Session row under the extension project
  Sessions.insert({
    session_id: sessionId,
    issue_id: issueId,
    project_id: project.id,
    scope_type: 'issue',
    user_id: virtualUser.id,
    name: `访客 ${profile.guest_uuid.slice(0, 8)}`,
    description: question.slice(0, 200),
    session_key: `extension-guest:${project.id}:${profile.guest_uuid}:${sessionId}`,
    model: resolvedModel.sessionModelValue,
    language: 'zh',
  } as any);
  Issues.touchActiveAndIncrement(issueId);

  const agent = ExtensionGuestRepo.createAgent({
    guest_uuid: profile.guest_uuid,
    project_id: project.id,
    virtual_user_id: virtualUser.id,
    issue_id: issueId,
    session_id: sessionId,
    model: resolvedModel.sessionModelValue,
    mount_dir: paths.mountDir,
    status: 'starting',
    gate_snapshot: JSON.stringify({ allowed_to_use: decision.allowed_to_use, reason: decision.reason || null }),
    input_text: question,
  });

  try {
    // ✨ 核心：派发访客 Agent 的首轮提示词并启动容器内 Agent
    // ✨ Core: dispatch the guest agent's first prompt and start the container agent
    await runSessionMessage({
      user: virtualUser,
      guestBillingActor: identity.user,
      sessionId,
      content,
      inputText: question,
      hasInputText: true,
      requestId: input.prepared?.requestId || uuid(),
      source: 'extension.guest_agent',
      kind: MOBIUS_KIND.extension,
      logger: console,
    } as any);
    ExtensionGuestRepo.updateAgent(agent.id, { status: 'running' });
  } catch (e: any) {
    ExtensionGuestRepo.updateAgent(agent.id, { status: 'failed', stopped_at: new Date().toISOString(), error: String(e?.message || e).slice(0, 1000) });
    throw e;
  }

  const fresh = ExtensionGuestRepo.getAgent(agent.id) || agent;
  const shaped = shapeGuestAgent(fresh, String(project.extension_name), config, profile, true);
  return { ok: true, agent: shaped, guest_token: identity.guestToken || undefined };
}

/* Stop a running guest agent: terminate its tmux session and mark it stopped. */
export async function stopGuestAgent(agentId: string, req: any, body?: any): Promise<any> {
  const { agent, project, config, profile } = getGuestAgentForRequester(agentId, req, body);
  if (agent.status === 'stopped') return { ok: true, agent: shapeGuestAgent(agent, String(project.extension_name), config, profile, false) };
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const bridgeModule = require('../bridge/instance');
    const bridge = bridgeModule.bridge || bridgeModule;
    const session = Sessions.findById(agent.session_id) as any;
    if (bridge?.closeSessionAsync) await bridge.closeSessionAsync(agent.session_id, session?.model || agent.model);
  } catch (e) {
    console.warn('[extension-guest-agent] stop close session failed:', (e as Error).message);
  }
  ExtensionGuestRepo.updateAgent(agent.id, { status: 'stopped', stopped_at: new Date().toISOString() });
  const fresh = ExtensionGuestRepo.getAgent(agent.id) || agent;
  return { ok: true, agent: shapeGuestAgent(fresh, String(project.extension_name), config, profile, false) };
}

export { effectiveProjectRole };

/* Issue/return a guest profile and token for anonymous open=everyone access. */
export function bootstrapGuestIdentity(extName: string, req: any, body?: any): any {
  const project = getExtensionProjectByName(extName);
  if (!project?.extension_name) throw httpError('未找到该拓展项目', 404);
  const config = getGuestConfig(project);
  if (!config.enabled) throw httpError('该拓展项目未启用访客 Agent', 403, 'GUEST_DISABLED');
  const identity = resolveGuestIdentity(req, project, config, body, { create: true });
  return {
    ok: true,
    guest_uuid: identity.profile.guest_uuid,
    guest_token: identity.guestToken || undefined,
    open: config.open,
  };
}
