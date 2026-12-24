import { db } from '../../db';
import { parseSkillId } from './skills-fs';
import { parseMemoryId } from './memories-fs';
import { ProjectMemberships } from '../repositories/project-memberships';

const RESOURCE_TYPES = new Set(['project', 'issue', 'research', 'session', 'skill', 'memory']);
const VISIBILITIES = new Set(['inherit', 'private', 'team', 'public', 'allowlist']);
// 项目可见性简化为 2 档: 私有(仅项目成员可见) / 公开(全员可读).
// 原 team/allowlist 由成员机制取代 (allowlist 用户已迁移为 viewer 成员).
const PROJECT_VISIBILITIES = new Set(['private', 'public']);
const FIXED_LOGO_REVIEW_PROJECT_ID = '9986bdc3';
const FIXED_LOGO_REVIEW_SESSION_NAME = '迭代 Three.js 光点标志空间';

function normalizeResourceType(type: any): string {
  const value = String(type || '').trim();
  return RESOURCE_TYPES.has(value) ? value : '';
}

function normalizeVisibility(value: any, fallback: string = 'private', allowInherit: boolean = true): string {
  const v = String(value || '').trim();
  if (!VISIBILITIES.has(v)) return fallback;
  if (v === 'inherit' && !allowInherit) return fallback === 'inherit' ? 'private' : fallback;
  return v;
}

function normalizeProjectVisibility(value: any, fallback: string = 'private'): string {
  const v = String(value || '').trim();
  return PROJECT_VISIBILITIES.has(v) ? v : fallback;
}

function uniqStringList(value: any): string[] {
  const input = Array.isArray(value)
    ? value
    : (typeof value === 'string' ? value.split(/[,\n]/) : []);
  const out = [];
  const seen = new Set();
  for (const item of input) {
    const id = String(item || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function userGroupId(user: any): string {
  if (!user?.id) return '';
  if (user.group_id) return String(user.group_id);
  try {
    return (db.prepare('SELECT group_id FROM users WHERE id = ?').get(user.id) as { group_id?: string } | undefined)?.group_id || '';
  } catch {
    return '';
  }
}

function userById(userId: any): any {
  if (!userId) return null;
  try {
    return db.prepare('SELECT id, group_id FROM users WHERE id = ?').get(userId) || null;
  } catch {
    return null;
  }
}

function sameGroup(user: any, ownerId: any): boolean {
  if (!user?.id || !ownerId) return false;
  const viewerGroup = userGroupId(user);
  const ownerGroup = (userById(ownerId) as { group_id?: string } | undefined)?.group_id || '';
  return !!viewerGroup && !!ownerGroup && viewerGroup === ownerGroup;
}

function envFlagEnabled(name: string): boolean {
  const candidates = [
    process.env[name],
    process.env[name.toUpperCase()],
    process.env[`FEATURE_${name.toUpperCase()}`],
  ];
  return candidates.some((value) => ['1', 'true', 'yes', 'on'].includes(String(value || '').trim().toLowerCase()));
}

function isV3RunSessionGateEnabled(): boolean {
  return envFlagEnabled('v3_run_session_gate');
}

function projectById(projectOrId: any): any {
  if (!projectOrId) return null;
  if (typeof projectOrId === 'object') return projectOrId;
  try { return db.prepare('SELECT * FROM projects WHERE id = ?').get(projectOrId) || null; }
  catch { return null; }
}

function issueById(issueOrId: any): any {
  if (!issueOrId) return null;
  if (typeof issueOrId === 'object') return issueOrId;
  try { return db.prepare('SELECT * FROM issues WHERE id = ?').get(issueOrId) || null; }
  catch { return null; }
}

function researchById(researchOrId: any): any {
  if (!researchOrId) return null;
  if (typeof researchOrId === 'object') return researchOrId;
  try { return db.prepare('SELECT * FROM researches WHERE id = ?').get(researchOrId) || null; }
  catch { return null; }
}

function sessionById(sessionOrId: any): any {
  if (!sessionOrId) return null;
  if (typeof sessionOrId === 'object') return sessionOrId;
  try { return db.prepare('SELECT * FROM sessions_v2 WHERE session_id = ?').get(sessionOrId) || null; }
  catch { return null; }
}

function isFixedLogoReviewSession(session: any): boolean {
  return !!(
    session
    && session.project_id === FIXED_LOGO_REVIEW_PROJECT_ID
    && String(session.name || '').includes(FIXED_LOGO_REVIEW_SESSION_NAME)
  );
}

function aclEntries(resourceType: any, resourceId: any, effect: string | null = null): any[] {
  const type = normalizeResourceType(resourceType);
  const id = String(resourceId || '').trim();
  if (!type || !id) return [];
  const whereEffect = effect === 'allow';
  return db.prepare(`
    SELECT subject_type, subject_id, effect, capabilities
    FROM resource_acl_entries
    WHERE resource_type = ? AND resource_id = ?
      ${whereEffect ? 'AND effect = ?' : ''}
    ORDER BY subject_type ASC, subject_id ASC
  `).all(...(whereEffect ? [type, id, effect] : [type, id])) as any[];
}

function aclMatches(user: any, row: any): boolean {
  if (!user?.id || !row) return false;
  if (row.subject_type === 'user') return row.subject_id === user.id;
  if (row.subject_type === 'group') return row.subject_id && row.subject_id === userGroupId(user);
  return false;
}

function hasAclEffect(user: any, resourceType: any, resourceId: any, effect: any): boolean {
  return aclEntries(resourceType, resourceId, effect).some((row) => aclMatches(user, row));
}

function accessPayload(resourceType: any, resourceId: any, fallbackVisibility: string = 'private'): any {
  const type = normalizeResourceType(resourceType);
  const id = String(resourceId || '').trim();
  let visibility = fallbackVisibility;
  if (type && id) {
    const row = db.prepare('SELECT visibility FROM resource_policies WHERE resource_type = ? AND resource_id = ?').get(type, id) as { visibility?: string } | undefined;
    if (row?.visibility) visibility = row.visibility;
  }
  const allows = aclEntries(type, id, 'allow');
  return {
    visibility,
    allow_user_ids: allows.filter((x) => x.subject_type === 'user').map((x) => x.subject_id),
    allow_group_ids: allows.filter((x) => x.subject_type === 'group').map((x) => x.subject_id),
  };
}

function projectAccessPayload(projectId: any): any {
  const project = projectById(projectId);
  const base = accessPayload('project', projectId, normalizeProjectVisibility(project?.visibility, 'private'));
  base.visibility = normalizeProjectVisibility(project?.visibility || base.visibility, 'private');
  return base;
}

function replaceAcl(resourceType: any, resourceId: any, effect: any, { userIds = [], groupIds = [] }: any = {}): void {
  const type = normalizeResourceType(resourceType);
  const id = String(resourceId || '').trim();
  if (!type || !id || !['allow'].includes(effect)) return;
  db.prepare('DELETE FROM resource_acl_entries WHERE resource_type = ? AND resource_id = ? AND effect = ?')
    .run(type, id, effect);
  const insert = db.prepare(`
    INSERT INTO resource_acl_entries (resource_type, resource_id, subject_type, subject_id, effect, capabilities)
    VALUES (?, ?, ?, ?, ?, '["read"]')
    ON CONFLICT(resource_type, resource_id, subject_type, subject_id, effect) DO UPDATE SET
      capabilities = excluded.capabilities,
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
  `);
  for (const userId of uniqStringList(userIds)) insert.run(type, id, 'user', userId, effect);
  for (const groupId of uniqStringList(groupIds)) insert.run(type, id, 'group', groupId, effect);
}

function setResourcePolicy(resourceType: any, resourceId: any, { visibility, createdBy, allowUserIds, allowGroupIds }: any = {}): any {
  const type = normalizeResourceType(resourceType);
  const id = String(resourceId || '').trim();
  if (!type || !id) return null;
  const allowInherit = type !== 'project';
  const existing = db.prepare('SELECT visibility, created_by FROM resource_policies WHERE resource_type = ? AND resource_id = ?')
    .get(type, id) as { visibility?: string; created_by?: string } | undefined;
  const fallback = existing?.visibility || (allowInherit ? 'inherit' : 'private');
  const normalized = visibility === undefined
    ? normalizeVisibility(fallback, allowInherit ? 'inherit' : 'private', allowInherit)
    : normalizeVisibility(visibility, allowInherit ? 'inherit' : 'private', allowInherit);
  db.prepare(`
    INSERT INTO resource_policies (resource_type, resource_id, visibility, created_by)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(resource_type, resource_id) DO UPDATE SET
      visibility = excluded.visibility,
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
  `).run(type, id, normalized, createdBy || existing?.created_by || null);
  if (allowUserIds !== undefined || allowGroupIds !== undefined) {
    replaceAcl(type, id, 'allow', { userIds: allowUserIds, groupIds: allowGroupIds });
  }
  return accessPayload(type, id, normalized);
}

function setProjectAccess(projectId: any, { visibility, allowUserIds, allowGroupIds }: any = {}): any {
  const project = projectById(projectId);
  if (!project) return null;
  const next = normalizeProjectVisibility(visibility, project.visibility || 'private');
  db.prepare("UPDATE projects SET visibility = ? WHERE id = ?").run(next, project.id);
  setResourcePolicy('project', project.id, {
    visibility: next,
    createdBy: project.created_by,
    allowUserIds,
    allowGroupIds,
  });
  return projectAccessPayload(project.id);
}

function allowedByVisibility(user: any, { resourceType, resourceId, ownerId, visibility, teamOwnerId }: any): boolean {
  if (!user?.id) return false;
  if (user.role === 'admin') return true;
  if (ownerId && user.id === ownerId) return true;
  if (hasAclEffect(user, resourceType, resourceId, 'allow')) return true;
  if (visibility === 'public') return true;
  if (visibility === 'team') return sameGroup(user, teamOwnerId || ownerId);
  return false;
}

// 受限群组(如"试用组")的项目可见性上下文: 取用户主群组(group_id)的受限模式 + 白名单.
// 结果挂到 user 对象上 —— readableProjectsForUser 用同一 user 过滤多个项目时只查一次库.
function ensureGroupVisCtx(user: any): { restricted: boolean; whitelist: Set<string> } {
  const ctx = { restricted: false, whitelist: new Set<string>() };
  if (user?.id) {
    const cached = (user as any).__groupVisCtx;
    if (cached) return cached;
    const gid = userGroupId(user);
    if (gid) {
      try {
        const g = db.prepare('SELECT project_visibility_mode FROM user_groups WHERE id = ?').get(gid) as { project_visibility_mode?: string } | undefined;
        if (g?.project_visibility_mode === 'restricted') {
          ctx.restricted = true;
          const rows = db.prepare('SELECT project_id FROM group_visible_projects WHERE group_id = ?').all(gid) as Array<{ project_id: string }>;
          ctx.whitelist = new Set(rows.map((r) => r.project_id));
        }
      } catch {
        // 查询失败(如迁移未完成缺表) 视为非受限, 不阻断可见性.
      }
    }
    (user as any).__groupVisCtx = ctx;
  }
  return ctx;
}

type EffectiveProjectRole = 'owner' | 'developer' | 'viewer' | null;

function explicitProjectRole(projectId: string, userId: string): string | null {
  const row = db.prepare('SELECT role FROM project_memberships WHERE project_id = ? AND user_id = ?')
    .get(projectId, userId) as { role?: string } | undefined;
  return row?.role || null;
}

function effectiveProjectRole(user: any, projectOrId: any): EffectiveProjectRole {
  const project = projectById(projectOrId);
  if (!project || !user?.id) return null;
  if (project.created_by === user.id) return 'owner';
  const explicit = explicitProjectRole(String(project.id), String(user.id));
  if (explicit === 'developer') return project.kind === 'extension' && user.role !== 'admin' ? 'viewer' : 'developer';
  if (explicit === 'viewer') return 'viewer';
  // 纯成员制: 无成员记录(非成员)或 none 一律无项目访问权限, 拓展项目也一样
  // Pure membership: non-members and none have no access for every project kind including extensions
  // 访客约定: none/无记录用户在 mobius extension 中视为访客(guest), guest=none, 保留低级拓展权限
  // Guest note: none/no-record users are guests in mobius extension (guest=none) with low-level extension permissions
  return null;
}

function canReadProject(user: any, projectOrId: any): boolean {
  return !!effectiveProjectRole(user, projectOrId);
}

function canManageProject(user: any, projectOrId: any): boolean {
  const project = projectById(projectOrId);
  if (!project || !user?.id) return false;
  // 管理员的管理中心权限由对应路由单独授予，不把 admin 身份变成项目内容权限。
  return project.created_by === user.id || effectiveProjectRole(user, project) === 'owner';
}

function canCreateIssue(user: any, projectOrId: any): boolean {
  return projectAllowsReaderWrite(user, projectOrId, 'can_post_issue');
}

function projectAllowsReaderWrite(user: any, projectOrId: any, _flagColumn: string): boolean {
  const project = projectById(projectOrId);
  if (!project || !user?.id) return false;
  const role = effectiveProjectRole(user, project);
  return role === 'owner' || role === 'developer';
}

function canSetIssueVisibilityWithinProject(projectOrId: any, visibility: any): boolean {
  const project = projectById(projectOrId);
  if (!project) return false;
  const projectVisibility = normalizeProjectVisibility(project.visibility, 'private');
  const issueVisibility = normalizeVisibility(visibility, 'inherit', true);
  if (issueVisibility === 'inherit' || issueVisibility === 'private') return true;
  if (projectVisibility === 'private') return false;
  if (projectVisibility === 'team') return issueVisibility === 'team';
  if (projectVisibility === 'public') return true;
  if (projectVisibility === 'allowlist') return issueVisibility === 'allowlist';
  return false;
}

function canReadIssue(user: any, issueOrId: any): boolean {
  const issue = issueById(issueOrId);
  if (!issue || !user?.id) return false;
  const project = projectById(issue.project_id);
  if (!project) return false;
  if (issue.created_by === user.id || project.created_by === user.id) return !!effectiveProjectRole(user, project);
  if (!canReadProject(user, project)) return false;
  return true;
}

function canManageIssue(user: any, issueOrId: any): boolean {
  const issue = issueById(issueOrId);
  if (!issue || !user?.id) return false;
  const project = projectById(issue.project_id);
  const role = project ? effectiveProjectRole(user, project) : null;
  return !!(project && role && (issue.created_by === user.id || role === 'owner' || role === 'developer'));
}

function canReadResearch(user: any, researchOrId: any): boolean {
  const research = researchById(researchOrId);
  if (!research || !user?.id) return false;
  const project = projectById(research.project_id);
  if (!project) return false;
  if (research.created_by === user.id || project.created_by === user.id) return !!effectiveProjectRole(user, project);
  if (!canReadProject(user, project)) return false;
  return true;
}

function canManageResearch(user: any, researchOrId: any): boolean {
  const research = researchById(researchOrId);
  if (!research || !user?.id) return false;
  const project = projectById(research.project_id);
  const role = project ? effectiveProjectRole(user, project) : null;
  return !!(project && role && (research.created_by === user.id || role === 'owner' || role === 'developer'));
}

function canCreateSessionForIssue(user: any, issueOrId: any): boolean {
  const issue = issueById(issueOrId);
  if (!issue || !user?.id) return false;
  if (!canReadIssue(user, issue)) return false;
  return projectAllowsReaderWrite(user, issue.project_id, 'can_run_session');
}

function canCreateSessionForResearch(user: any, researchOrId: any): boolean {
  const research = researchById(researchOrId);
  return !!research && canReadResearch(user, research) && projectAllowsReaderWrite(user, research.project_id, 'can_run_session');
}

function canReadSession(user: any, sessionOrId: any): boolean {
  const session = sessionById(sessionOrId);
  if (!session || !user?.id) return false;
  const project = projectById(session.project_id);
  if (!project) return false;
  // 拓展访客可在项目内创建自己的会话并查看其状态/事件；非成员或 none 成员只允许读取自己的会话。
  // Extension guests may create and inspect their own sessions even without a project role.
  if (project.kind === 'extension' && session.user_id === user.id) return true;
  if (!effectiveProjectRole(user, project)) return false;
  // 固定教程会话仍可公开读取，但不授予操作权。
  if (isFixedLogoReviewSession(session)) return true;
  return true;
}

function canOperateSession(user: any, sessionOrId: any): boolean {
  const session = sessionById(sessionOrId);
  if (!session || !user?.id) return false;
  const project = projectById(session.project_id);
  if (!project) return false;
  // 访客说明: none/无记录用户在 mobius extension 中被视为访客（guest），记住 guest=none；访客仍可操作自己名下的会话等低级权限。
  // Guest note: none/no-record users are guests in mobius extension (guest=none) and may still operate their own sessions.
  if (session.user_id === user.id) return true;
  const role = effectiveProjectRole(user, project);
  if (role === 'viewer' || !role) return false;
  return role === 'owner' || role === 'developer';
}

function parsedContextId(kind: string, id: any): any {
  return kind === 'skill' ? parseSkillId(id) : parseMemoryId(id);
}

function defaultContextVisibility(kind: string, item: any): string {
  if (!item) return 'private';
  if (item.scope === 'project') return 'inherit';
  return 'private';
}

function contextPolicy(kind: string, item: any): string {
  const fallback = defaultContextVisibility(kind, item);
  const row = db.prepare('SELECT visibility FROM resource_policies WHERE resource_type = ? AND resource_id = ?')
    .get(kind, item.id) as { visibility?: string } | undefined;
  return normalizeVisibility(row?.visibility, fallback, true);
}

function canReadContextItem(user: any, kind: string, item: any): boolean {
  if (!item || !user?.id) return false;
  if (kind === 'skill' && item.scope === 'builtin') return true;
  const parsed = parsedContextId(kind, item.id);
  if (!parsed) return false;
  const creatorId = parsed.userId || item.created_by || item.owner_id;
  // parsed.userId 是 username; created_by / owner_id (若来自 DB 行) 才是 uuid.
  // parsed.userId is a username; created_by / owner_id from a DB row are uuids.
  const isOwner = parsed.userId ? parsed.userId === user.username : creatorId === user.id;
  if (isOwner) return true;
  if (parsed.scope === 'project') {
    const project = projectById(parsed.projectId || item.owner_id);
    if (!project) return false;
    // 项目级 skill/memory 一律跟随项目: 能读项目(= 项目成员 / admin / owner)即可读,
    // 不再单独设可见性 / 指定用户 (与项目成员制统一).
    return canReadProject(user, project);
  }
  // 用户级上下文不再通过 public/team/allowlist/ACL 间接放行。
  return false;
}

function canManageContextItem(user: any, kind: string, item: any): boolean {
  if (!item || !user?.id) return false;
  const parsed = parsedContextId(kind, item.id);
  if (!parsed) return false;
  // skill/memory id 里编的是 username (user:<username>:<dir>), 不是 uuid; 项目所有者比较仍用 uuid.
  // Skill/memory ids embed the username, not the uuid; project ownership still compares uuids.
  if (parsed.userId === user.username) return true;
  if (parsed.scope === 'project') {
    const project = projectById(parsed.projectId || item.owner_id);
    return project?.created_by === user.id;
  }
  return false;
}

function canContributeProjectContext(user: any, projectOrId: any): boolean {
  const role = effectiveProjectRole(user, projectOrId);
  return role === 'owner' || role === 'developer';
}

function filterReadableContextItems(user: any, kind: string, items: any): any[] {
  return (Array.isArray(items) ? items : []).filter((item) => canReadContextItem(user, kind, item));
}

function contextAccessPayload(kind: string, item: any): any {
  if (!item) return null;
  return accessPayload(kind, item.id, defaultContextVisibility(kind, item));
}

function withContextAccess(kind: string, item: any, user: any = null): any {
  if (!item) return item;
  const access = contextAccessPayload(kind, item);
  return {
    ...item,
    visibility: access.visibility,
    access,
    hidden: user?.id ? isHidden(user.id, kind, item.id) : false,
    can_manage: user ? canManageContextItem(user, kind, item) : false,
  };
}

function isHidden(userId: any, resourceType: any, resourceId: any): boolean {
  const type = normalizeResourceType(resourceType);
  const uid = String(userId || '').trim();
  const id = String(resourceId || '').trim();
  if (!type || !uid || !id) return false;
  return !!db.prepare(`
    SELECT 1 FROM user_resource_hides
    WHERE user_id = ? AND resource_type = ? AND resource_id = ?
  `).get(uid, type, id);
}

function setHidden(userId: any, resourceType: any, resourceId: any, hidden: boolean): boolean {
  const type = normalizeResourceType(resourceType);
  const uid = String(userId || '').trim();
  const id = String(resourceId || '').trim();
  if (!type || !uid || !id) return false;
  if (hidden) {
    db.prepare(`
      INSERT INTO user_resource_hides (user_id, resource_type, resource_id)
      VALUES (?, ?, ?)
      ON CONFLICT(user_id, resource_type, resource_id) DO NOTHING
    `).run(uid, type, id);
  } else {
    db.prepare(`
      DELETE FROM user_resource_hides
      WHERE user_id = ? AND resource_type = ? AND resource_id = ?
    `).run(uid, type, id);
  }
  return true;
}

export {
  normalizeVisibility,
  normalizeProjectVisibility,
  uniqStringList,
  projectAccessPayload,
  accessPayload,
  setProjectAccess,
  setResourcePolicy,
  isV3RunSessionGateEnabled,
  canSetIssueVisibilityWithinProject,
  canReadProject,
  effectiveProjectRole,
  canManageProject,
  projectAllowsReaderWrite,
  canCreateIssue,
  canReadIssue,
  canManageIssue,
  canReadResearch,
  canManageResearch,
  canCreateSessionForIssue,
  canCreateSessionForResearch,
  canReadSession,
  canOperateSession,
  canReadContextItem,
  canManageContextItem,
  canContributeProjectContext,
  filterReadableContextItems,
  withContextAccess,
  contextAccessPayload,
  isHidden,
  setHidden,
};
