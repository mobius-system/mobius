/**
 * session-context.ts — 把 Web 端 ContextPanel 上展示的元数据
 * (用户 / 项目 / Issue / Session / Skill / Memory) 拼成一段可注入到 prompt 的字符串.
 *
 * 仅在 session 首次发消息时注入一次, 后续轮次依赖对话历史.
 * 同一字符串通过 GET /api/sessions/:id/context-preview 暴露给前端预览按钮.
 */
import { Sessions } from '../repositories/sessions';
import { Issues } from '../repositories/issues';
import { Researches } from '../repositories/researches';
import { Projects } from '../repositories/projects';
import { Skills } from '../repositories/skills';
import { Memories } from '../repositories/memories';
import { PORT, HIDDEN_FOLDER_NAME } from '../config';
import { resolveEffectiveSkills } from './skill-resolver';
import { parseSkillId } from './skills-fs';
import { TARGET_SUBDIR as SKILLS_SUBDIR } from './session-skills-sync';
import { isGitRepoRoot } from './workspace';
import { guestPathsForSession } from './extension-guest-config';
import { pendingTransferPaths } from './session-transfer';
import { filterReadableContextItems } from './access-control';
import { isAssistantSession } from './assistant-session';
import { readIssueKnowledgeShape } from './project-knowledge';
import { BUILTIN_MEMORIES } from './builtin-memories';
import { pcClientRequiresAimuxSkill, pcTaskModePrompt } from './pc-client-context';
import {
  SESSION_SECTIONS,
  QuestionTitle,
  SYSTEM_PROMPT_SECTION_KEYS,
  MOBIUS_SYSTEM_PROMPT_OPEN,
  MOBIUS_SYSTEM_PROMPT_CLOSE,
  type SectionCtx,
} from './session-context-sections';

// =====================================================================
// 上下文拼装: 文本块全部定义在 ./session-context-sections (前后端共用的零依赖目录,
// 标题与匹配正则同源派生), 这里只负责把服务端能力预计算注入 ctx, 再按顺序编排。
// =====================================================================

// 注入语言归一: 仅 'zh' / 'en', 其余回退中文.
function normalizeLanguage(value: any): 'zh' | 'en' {
  return value === 'en' ? 'en' : 'zh';
}

interface FormatDeps {
  isGitRepoRoot: (root: string) => boolean;
  isAssistantSession: (session: any) => boolean;
  pcTaskModePrompt: (raw: unknown, language: 'zh' | 'en') => string;
  builtinMemories: any[];
  env: { port: any; hiddenFolderName: string; skillsSubdir: string };
}

const REAL_FORMAT_DEPS: FormatDeps = {
  isGitRepoRoot,
  isAssistantSession,
  pcTaskModePrompt,
  builtinMemories: BUILTIN_MEMORIES,
  env: { port: PORT, hiddenFolderName: HIDDEN_FOLDER_NAME, skillsSubdir: SKILLS_SUBDIR },
};

// 把服务端能力预计算成纯数据注入 ctx, 让 sections 的 build 保持纯函数 (同 ctx → 同文本)。
// deps 仅供测试注入确定性桩, 生产走 REAL_FORMAT_DEPS。
function buildSectionCtx(sources: any, D: FormatDeps): SectionCtx {
  const research = sources.research;
  const session = sources.session;
  const realSessionId = session?.session_id && session.session_id !== '(待创建)' ? session.session_id : '';
  const wtApplies = !!(sources.issue && sources.issue.use_worktree && sources.project && sources.project.bind_path);
  return {
    ...sources,
    env: D.env,
    builtin_memories: D.builtinMemories,
    worktree_is_repo_root: wtApplies ? D.isGitRepoRoot(sources.project.bind_path) : false,
    pc_task_mode_prompt_zh: D.pcTaskModePrompt(session?.pc_client_metadata, 'zh'),
    pc_task_mode_prompt_en: D.pcTaskModePrompt(session?.pc_client_metadata, 'en'),
    session_is_assistant: D.isAssistantSession(session),
  };
}

// 段间连接复刻旧版 lines.push 序列: 默认 '\n\n'; completionFlag.tightNext='\n'
// (旧版该段尾不带空行, 其后的 Issue/Session 紧跟); pcTaskMode.doubleGap='\n\n\n'
// (旧版该段以 '\n## ' 开头, 与前段间双空行)。
// systemPromptMarker 开关: 命中 SYSTEM_PROMPT_SECTION_KEYS 的段 (含 Memory/Skill 全部条目)
// 各自包一对 <mobius_system_prompt> 标记, 仍随首条消息下发, claude-code 驱动层按标记抽走
// 经 --append-system-prompt 注入系统提示词。不开开关 = 与历史逐字节一致的全文
// (快照/预览/@转移/parity 测试全走这条路)。
export function formatBody(
  sources: any,
  deps?: Partial<FormatDeps>,
  opts?: { systemPromptMarker?: boolean; guestContextOnly?: boolean },
): string {
  const D: FormatDeps = { ...REAL_FORMAT_DEPS, ...(deps || {}) };
  const lang = normalizeLanguage(sources.language);
  const ctx = buildSectionCtx(sources, opts?.guestContextOnly ? { ...D, builtinMemories: [] } : D);
  const marker = !!opts?.systemPromptMarker;
  let out = '';
  let prevTight = false;
  for (const section of SESSION_SECTIONS) {
    if (opts?.guestContextOnly && section.key !== 'skills' && section.key !== 'memory') continue;
    const text = section.build[lang](ctx, section.title);
    if (!text || !text.trim()) continue;
    const block = marker && SYSTEM_PROMPT_SECTION_KEYS.has(section.key)
      ? `${MOBIUS_SYSTEM_PROMPT_OPEN}\n${text}\n${MOBIUS_SYSTEM_PROMPT_CLOSE}`
      : text;
    if (!out) out = block;
    else out += (section.doubleGap ? '\n\n\n' : prevTight ? '\n' : '\n\n') + block;
    prevTight = !!section.tightNext;
  }
  return out.trimEnd();
}

function compactSkillForSnapshot(sk: any): any {
  if (!sk || !sk.id) return null;
  const parsed = parseSkillId(sk.id);
  return {
    id: sk.id,
    scope: sk.scope,
    name: sk.name,
    description: sk.description || '',
    research_role: sk.research_role || '',
    dirName: sk.dirName || (parsed ? parsed.dirName : null),
    body: sk.body || '',
    // 技能来源/投稿状态: 会话 Skill 面板要显示「来自市场 / 来自套件 / 未发布」.
    market: sk.market || null,
  };
}

function compactMemoryForSnapshot(m: any): any {
  if (!m || !m.id) return null;
  return {
    id: m.id,
    scope: m.scope,
    name: m.name,
    description: m.description || '',
    body: m.body || '',
  };
}

function stripContextItemBodies(sources: any): any {
  if (!sources || typeof sources !== 'object') return sources;
  const mapSkill = (sk: any) => sk && typeof sk === 'object' ? {
    id: sk.id,
    scope: sk.scope,
    name: sk.name,
    description: sk.description || '',
    research_role: sk.research_role || '',
    dirName: sk.dirName || null,
    contributor_id: sk.contributor_id || null,
    meta: sk.meta || null,
  } : sk;
  const mapMemory = (memory: any) => memory && typeof memory === 'object' ? {
    id: memory.id,
    scope: memory.scope,
    name: memory.name,
    description: memory.description || '',
    contributor_id: memory.contributor_id || null,
  } : memory;
  return {
    ...sources,
    skills: Array.isArray(sources.skills) ? sources.skills.map(mapSkill) : sources.skills,
    memories: Array.isArray(sources.memories) ? sources.memories.map(mapMemory) : sources.memories,
  };
}

function normalizeSelectionSnapshot(raw: any): any {
  if (!raw) return null;
  let parsed = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw); } catch { return null; }
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const skills = Array.isArray(parsed.skills) ? parsed.skills.map(compactSkillForSnapshot).filter(Boolean) : [];
  const memories = Array.isArray(parsed.memories) ? parsed.memories.map(compactMemoryForSnapshot).filter(Boolean) : [];
  const allSkills = Array.isArray(parsed.all_skills)
    ? parsed.all_skills.map((item: any) => {
      const sk = compactSkillForSnapshot(item);
      return sk ? { ...sk, enabled: item.enabled !== false } : null;
    }).filter(Boolean)
    : skills.map((sk: any) => ({ ...sk, enabled: true }));
  const allMemories = Array.isArray(parsed.all_memories)
    ? parsed.all_memories.map((item: any) => {
      const memory = compactMemoryForSnapshot(item);
      return memory ? { ...memory, enabled: item.enabled !== false } : null;
    }).filter(Boolean)
    : memories.map((memory: any) => ({ ...memory, enabled: true }));
  const totals = parsed.totals && typeof parsed.totals === 'object' ? {
    skills: Number.isFinite(Number(parsed.totals.skills)) ? Number(parsed.totals.skills) : skills.length,
    memories: Number.isFinite(Number(parsed.totals.memories)) ? Number(parsed.totals.memories) : memories.length,
  } : { skills: allSkills.length, memories: allMemories.length };
  return {
    version: parsed.version || 1,
    skills,
    memories,
    all_skills: allSkills,
    all_memories: allMemories,
    totals,
    excluded_skill_ids: Array.isArray(parsed.excluded_skill_ids) ? parsed.excluded_skill_ids.filter((x: any) => typeof x === 'string') : [],
    excluded_memory_ids: Array.isArray(parsed.excluded_memory_ids) ? parsed.excluded_memory_ids.filter((x: any) => typeof x === 'string') : [],
  };
}

function parseJsonObject(raw: any): any {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function parseStoredIdArray(raw: any): string[] {
  if (Array.isArray(raw)) return raw.filter((x: any) => typeof x === 'string' && x.length > 0);
  if (typeof raw !== 'string' || raw.length === 0) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x: any) => typeof x === 'string' && x.length > 0) : [];
  } catch {
    return [];
  }
}

function uniqueAllowedIds(ids: any, allowedIds: Set<string> | null): string[] {
  const out: string[] = [];
  const seen = new Set();
  for (const id of Array.isArray(ids) ? ids : []) {
    if (typeof id !== 'string' || id.length === 0) continue;
    if (allowedIds && !allowedIds.has(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function buildSelectionSnapshotFromSources(selectedSources: any, totalSources: any, excludedSkillIds: any, excludedMemoryIds: any): any {
  const selected = selectedSources || {};
  const total = totalSources || selected;
  // 会话记录只留 id / 名称等元数据, 不存正文: 正文按需从实时库读取 (见 routes/sessions context-item).
  const dropBody = (item: any) => ({ ...item, body: '' });
  const skills = Array.isArray(selected.skills) ? selected.skills.map(compactSkillForSnapshot).filter(Boolean).map(dropBody) : [];
  const memories = Array.isArray(selected.memories) ? selected.memories.map(compactMemoryForSnapshot).filter(Boolean).map(dropBody) : [];
  const enabledSkillIds = new Set(skills.map((sk: any) => sk.id));
  const enabledMemoryIds = new Set(memories.map((memory: any) => memory.id));
  const allSkills = (Array.isArray(total.skills) ? total.skills : skills)
    .map(compactSkillForSnapshot)
    .filter(Boolean)
    .map(dropBody)
    .map((sk: any) => ({ ...sk, enabled: enabledSkillIds.has(sk.id) }));
  const allMemories = (Array.isArray(total.memories) ? total.memories : memories)
    .map(compactMemoryForSnapshot)
    .filter(Boolean)
    .map(dropBody)
    .map((memory: any) => ({ ...memory, enabled: enabledMemoryIds.has(memory.id) }));
  return {
    version: 1,
    skills,
    memories,
    all_skills: allSkills,
    all_memories: allMemories,
    totals: { skills: allSkills.length, memories: allMemories.length },
    excluded_skill_ids: Array.isArray(excludedSkillIds) ? excludedSkillIds : [],
    excluded_memory_ids: Array.isArray(excludedMemoryIds) ? excludedMemoryIds : [],
  };
}

function getProjectUserContextWhitelist(projectId: any, user: any): { skill_ids: any; memory_ids: any } {
  if (!projectId || !user?.id) return { skill_ids: null, memory_ids: null };
  try {
    return Projects.getUserContextWhitelist(projectId, user.id);
  } catch (e) {
    console.warn(`[session-context] load project user context whitelist failed (${projectId}/${user.id}): ${e.message}`);
    return { skill_ids: null, memory_ids: null };
  }
}

function filterUserLevelByWhitelist(items: any, whitelistIds: any): any {
  if (!Array.isArray(whitelistIds)) return items;
  const allowed = new Set(whitelistIds);
  return (Array.isArray(items) ? items : []).filter((item: any) => item.scope !== 'user' || allowed.has(item.id));
}

function filterBuiltinByWhitelist(items: any, whitelistIds: any): any {
  if (!Array.isArray(whitelistIds)) return items;
  const allowed = new Set(whitelistIds);
  return (Array.isArray(items) ? items : []).filter((item: any) => item.scope !== 'builtin' || allowed.has(item.id));
}

// 把 forcedSkillSet 应用到已通过白名单过滤的 builtinSkills / userProjectSkills.
// 当白名单启用且不包含某个必选 skill 时, 白名单为准: 不注入该 skill, 并把冲突信息
// {id, name} 收集到返回数组, 交由前端在 skill 选择界面提示 "必选skill与当前的skill白名单冲突".
// 否则 (无白名单 或 白名单允许) 保持原有行为: 把必选 skill 补齐到 builtinSkills.
// 注意: 调用方传入的 builtinSkills 是按引用传递, 本函数会在其上 push 新元素.
function applyForcedSkills(builtinSkills: any[], userProjectSkills: any[], forcedSkillSet: Set<string>, userWhitelist: any): any[] {
  const conflicts: any[] = [];
  const wlBuiltin = userWhitelist ? userWhitelist.builtin_skill_ids : null;
  const wlUser = userWhitelist ? userWhitelist.skill_ids : null;
  for (const id of forcedSkillSet) {
    if (builtinSkills.some(s => s.id === id) || userProjectSkills.some(s => s.id === id)) continue;
    const isBuiltin = id.startsWith('builtin:');
    const wl = isBuiltin ? wlBuiltin : wlUser;
    if (Array.isArray(wl) && !wl.includes(id)) {
      const sk = Skills.findById(id);
      if (sk) conflicts.push({ id, name: sk.name });
      continue; // 白名单为准, 不注入
    }
    const forced = Skills.findById(id);
    if (forced) builtinSkills.push(forced);
  }
  return conflicts;
}

function shapeSkillForContext(s: any): any {
  const parsed = parseSkillId(s.id);
  return {
    id: s.id,
    scope: s.scope,
    name: s.name,
    description: s.description,
    research_role: s.research_role || '',
    body: s.body || '',
    dirName: parsed ? parsed.dirName : null,
    // 项目级 skill 的贡献者 (升级/安装人) — 供前端标记「由我升级, 可取消」
    contributor_id: s.scope === 'project' ? (s.created_by || null) : null,
    // 技能来源/投稿状态: 会话 Skill 面板显示「来自市场 / 来自套件 / 未发布」.
    market: s.market || null,
    // 实现细则元数据 (frontmatter allowed-tools/compatibility/license), 供欢迎页列表渲染徽标.
    meta: {
      allowed_tools: s.allowed_tools || '',
      compatibility: s.compatibility || '',
      license: s.license || '',
    },
  };
}

function listUserProjectContextSkills(user: any, projectId: any): any {
  const userWhitelist = getProjectUserContextWhitelist(projectId, user);
  const readable = filterReadableContextItems(
    user,
    'skill',
    user && projectId ? Skills.listForIssue(user.username, projectId) : [],
  );
  return filterUserLevelByWhitelist(readable, userWhitelist.skill_ids);
}

function listBuiltinContextSkills(user: any, projectId: any): any {
  const userWhitelist = getProjectUserContextWhitelist(projectId, user);
  return filterBuiltinByWhitelist(
    Skills.listBuiltin(),
    (userWhitelist as any).builtin_skill_ids,
  );
}

const ASSISTANT_ISSUE_TITLE = '小莫对话';
const ASSISTANT_REQUIRED_BUILTIN_SKILL_ID = 'builtin:mobius-assistant';
// 拓展项目 (project.kind === 'extension') 的所有 Session 强制必选 mobius-extension skill,
// 保证 agent 始终带上拓展开发协议 (handler / SDK / 目录规范) 上下文.
const EXTENSION_REQUIRED_BUILTIN_SKILL_ID = 'builtin:mobius-extension';
// 系统宏观规划 Issue (is_planning=1) 的所有 Session 强制必选 mobius-planner skill,
// 保证 agent 严格遵守"只读写 project_knowledge.md, 严禁动代码"的协议.
const PLANNING_REQUIRED_BUILTIN_SKILL_ID = 'builtin:mobius-planner';
// 自迭代项目 (project.is_self_develop, 即 bind_path === APP_DIR) 的所有 Session
// 强制必选 mobius-self-iter skill, 保证 agent 知道"先 commit 再 python3 start.py"的自迭代协议.
const SELF_ITER_REQUIRED_BUILTIN_SKILL_ID = 'builtin:mobius-self-iter';
// Electron pc/dual 与全部 TUI 任务都需要 mobius-aimux, 后端强制注入.
const PC_TASK_REQUIRED_BUILTIN_SKILL_ID = 'builtin:mobius-aimux';

function forcedIssueSkillIds(issue: any, project: any): Set<string> {
  const ids = new Set<string>();
  if (issue?.title === ASSISTANT_ISSUE_TITLE) ids.add(ASSISTANT_REQUIRED_BUILTIN_SKILL_ID);
  if (project?.kind === 'extension') ids.add(EXTENSION_REQUIRED_BUILTIN_SKILL_ID);
  if (issue?.is_planning) ids.add(PLANNING_REQUIRED_BUILTIN_SKILL_ID);
  if (project?.is_self_develop) ids.add(SELF_ITER_REQUIRED_BUILTIN_SKILL_ID);
  return ids;
}

function forcedResearchSkillIds(project: any): Set<string> {
  const ids = new Set<string>();
  if (project?.kind === 'extension') ids.add(EXTENSION_REQUIRED_BUILTIN_SKILL_ID);
  if (project?.is_self_develop) ids.add(SELF_ITER_REQUIRED_BUILTIN_SKILL_ID);
  return ids;
}

// 共用部分: 从 issue + project 计算 skill / memory 列表, 不依赖 session.
// sessionExclusions = { skills: [id...], memories: [id...] } 可选, 在 issue 默认集合上再做减法.
function gatherIssueSources(user: any, issue: any, sessionExclusions: any): any {
  const projectId = issue ? issue.project_id : null;
  const project = projectId ? Projects.findById(projectId) : null;
  const userWhitelist = getProjectUserContextWhitelist(projectId, user);
  const forcedSkillSet = forcedIssueSkillIds(issue, project);
  if (pcClientRequiresAimuxSkill(sessionExclusions?.pc_client_metadata)) {
    forcedSkillSet.add(PC_TASK_REQUIRED_BUILTIN_SKILL_ID);
  }

  let skillSelected = [], skillExcluded = [];
  if (issue) {
    try { skillSelected = JSON.parse(issue.selected_skills || '[]'); } catch {}
    try { skillExcluded = JSON.parse(issue.excluded_skills || '[]'); } catch {}
    if (!Array.isArray(skillSelected)) skillSelected = [];
    if (!Array.isArray(skillExcluded)) skillExcluded = [];
  }

  const exSkillSet = new Set(sessionExclusions && Array.isArray(sessionExclusions.skills) ? sessionExclusions.skills : []);
  const exMemSet = new Set(sessionExclusions && Array.isArray(sessionExclusions.memories) ? sessionExclusions.memories : []);

  let effectiveSkills: any[] = [];
  let forcedSkillConflicts: any[] = [];
  if (issue && projectId && user) {
    const userProjectSkills = resolveEffectiveSkills(
      listUserProjectContextSkills(user, projectId),
      { selected: skillSelected, excluded: skillExcluded },
    );
    let builtinSkills = listBuiltinContextSkills(user, projectId);
    // 必选 skill 与白名单冲突时, 白名单为准: 仅在白名单允许 (或无白名单) 的前提下补齐
    // 必选 skill; 否则记录冲突交由前端提示, 不强行注入.
    forcedSkillConflicts = applyForcedSkills(builtinSkills, userProjectSkills, forcedSkillSet, userWhitelist);
    effectiveSkills = [...userProjectSkills, ...builtinSkills]
      .filter(s => forcedSkillSet.has(s.id) || !exSkillSet.has(s.id))
      .map(shapeSkillForContext);
  }

  let effectiveMemories: any[] = [];
  try {
    const userMemories = filterUserLevelByWhitelist(
      user ? Memories.listForUser(user.username) : [],
      userWhitelist.memory_ids,
    );
    const projectMemories = projectId ? filterReadableContextItems(user, 'memory', Memories.listForProject(projectId)) : [];
    // 本任务知识 (issue_knowledge.md): 与项目知识同构, 但只为本 issue 注入, 不入 memory 库,
    // 因此不会出现在其它 issue 的记忆列表里. 像普通 memory 一样可被 exMemSet 排除 (可选).
    const issueKnowledgeMemory = (issue && project) ? readIssueKnowledgeShape(project, issue) : null;
    const candidateMemories = [...userMemories, ...projectMemories];
    if (issueKnowledgeMemory) candidateMemories.push(issueKnowledgeMemory);
    effectiveMemories = candidateMemories
      .filter(m => !exMemSet.has(m.id))
      .map(m => ({
        id: m.id,
        scope: m.scope,
        name: m.name,
        description: m.description,
        body: m.body || '',
        contributor_id: m.scope === 'project' ? (m.created_by || null) : null,
      }));
  } catch (e) {
    effectiveMemories = [];
  }

  return {
    user: user ? { id: user.id, username: user.username, display_name: user.display_name, role: user.role } : null,
    project: project ? { id: project.id, name: project.name, description: project.description || '', bind_path: project.bind_path || '' } : null,
    issue: issue ? {
      id: issue.id, title: issue.title, description: issue.description || '', status: issue.status,
      selected_skills: skillSelected, excluded_skills: skillExcluded,
      use_worktree: !!issue.use_worktree,
      worktree_branch: (issue.worktree_branch || '').trim() || issue.id,
    } : null,
    skills: effectiveSkills,
    memories: effectiveMemories,
    forced_skill_conflicts: forcedSkillConflicts,
  };
}

// Research 复用项目级 + 用户级 Skill/Memory, 不引入 research 级 overrides.
function gatherResearchSources(user: any, research: any, sessionExclusions: any): any {
  const projectId = research ? research.project_id : null;
  const project = projectId ? Projects.findById(projectId) : null;
  const userWhitelist = getProjectUserContextWhitelist(projectId, user);
  const forcedSkillSet = forcedResearchSkillIds(project);
  if (pcClientRequiresAimuxSkill(sessionExclusions?.pc_client_metadata)) {
    forcedSkillSet.add(PC_TASK_REQUIRED_BUILTIN_SKILL_ID);
  }
  const exSkillSet = new Set(sessionExclusions && Array.isArray(sessionExclusions.skills) ? sessionExclusions.skills : []);
  const exMemSet = new Set(sessionExclusions && Array.isArray(sessionExclusions.memories) ? sessionExclusions.memories : []);

  let effectiveSkills: any[] = [];
  let forcedSkillConflicts: any[] = [];
  if (research && projectId && user) {
    const userProjectSkills = resolveEffectiveSkills(
      listUserProjectContextSkills(user, projectId),
      { selected: [], excluded: [] },
    );
    let builtinSkills = listBuiltinContextSkills(user, projectId);
    forcedSkillConflicts = applyForcedSkills(builtinSkills, userProjectSkills, forcedSkillSet, userWhitelist);
    effectiveSkills = [...userProjectSkills, ...builtinSkills]
      .filter(s => forcedSkillSet.has(s.id) || !exSkillSet.has(s.id))
      .map(shapeSkillForContext);
  }

  let effectiveMemories: any[] = [];
  try {
    const userMemories = filterUserLevelByWhitelist(
      user ? Memories.listForUser(user.username) : [],
      userWhitelist.memory_ids,
    );
    const projectMemories = projectId ? filterReadableContextItems(user, 'memory', Memories.listForProject(projectId)) : [];
    effectiveMemories = [...userMemories, ...projectMemories]
      .filter(m => !exMemSet.has(m.id))
      .map(m => ({
        id: m.id,
        scope: m.scope,
        name: m.name,
        description: m.description,
        body: m.body || '',
        contributor_id: m.scope === 'project' ? (m.created_by || null) : null,
      }));
  } catch (e) {
    effectiveMemories = [];
  }

  return {
    user: user ? { id: user.id, username: user.username, display_name: user.display_name, role: user.role } : null,
    project: project ? { id: project.id, name: project.name, description: project.description || '', bind_path: project.bind_path || '' } : null,
    research: research ? {
      id: research.id,
      title: research.title,
      description: research.description || '',
      status: research.status,
      project_id: research.project_id,
    } : null,
    skills: effectiveSkills,
    memories: effectiveMemories,
    forced_skill_conflicts: forcedSkillConflicts,
  };
}

function gatherSources(user: any, sessionId: string): any {
  const session = Sessions.findById(sessionId);
  if (!session) return null;
  const storedSelection = normalizeSelectionSnapshot(session.session_selection_snapshot);

  // 读 session 自身的勾选状态 (Wizard 第二步取消的 skill/memory id 列表).
  let exSkills = [], exMemories = [];
  try { exSkills = JSON.parse(session.session_excluded_skills || '[]'); } catch {}
  try { exMemories = JSON.parse(session.session_excluded_memories || '[]'); } catch {}
  if (!Array.isArray(exSkills)) exSkills = [];
  if (!Array.isArray(exMemories)) exMemories = [];

  if (session.scope_type === 'research') {
    const research = session.research_id ? Researches.findById(session.research_id) : null;
    const researchSources = gatherResearchSources(
      user,
      research,
      storedSelection
        ? { skills: [], memories: [], pc_client_metadata: session.pc_client_metadata }
        : { skills: exSkills, memories: exMemories, pc_client_metadata: session.pc_client_metadata },
    );
    if (storedSelection) {
      // 勾选状态取记录, 正文/名称一律取实时库 (快照里的旧正文不再参与注入).
      researchSources.skills = keepUsedContextItems(researchSources.skills, storedSelection.skills);
      researchSources.memories = keepUsedContextItems(researchSources.memories, storedSelection.memories, liveMemoryId);
      researchSources.selection_totals = storedSelection.totals;
      researchSources.selection_excluded_skill_ids = storedSelection.excluded_skill_ids;
      researchSources.selection_excluded_memory_ids = storedSelection.excluded_memory_ids;
    }
    const peers = research?.id
      ? Sessions.listAllByResearch(research.id)
        .filter(s => s.session_id !== session.session_id)
        .map(s => ({
          session_id: s.session_id,
          name: s.name,
          status: s.status,
          research_role: s.research_role,
          created_at: s.created_at,
        }))
      : [];
    return {
      ...researchSources,
      research_peers: peers,
      transfer: pendingTransferPaths(sessionId),
    language: normalizeLanguage(session.language),
      session: {
        session_id: session.session_id,
        session_key: session.session_key || '',
        user_id: session.user_id || '',
        name: session.name,
        description: session.description || '',
        status: session.status,
        research_role: session.research_role || '',
        pc_client_metadata: session.pc_client_metadata ?? null,
      },
    };
  }

  const issue = session.issue_id ? Issues.findById(session.issue_id) : null;
  const issueSources = gatherIssueSources(
    user,
    issue,
    storedSelection
      ? { skills: [], memories: [], pc_client_metadata: session.pc_client_metadata }
      : { skills: exSkills, memories: exMemories, pc_client_metadata: session.pc_client_metadata },
  );
  if (storedSelection) {
    // 勾选状态取记录, 正文/名称一律取实时库 (快照里的旧正文不再参与注入).
    issueSources.skills = keepUsedContextItems(issueSources.skills, storedSelection.skills);
    issueSources.memories = keepUsedContextItems(issueSources.memories, storedSelection.memories, liveMemoryId);
    issueSources.selection_totals = storedSelection.totals;
    issueSources.selection_excluded_skill_ids = storedSelection.excluded_skill_ids;
    issueSources.selection_excluded_memory_ids = storedSelection.excluded_memory_ids;
  }
  return {
    ...issueSources,
    transfer: pendingTransferPaths(sessionId),
    language: normalizeLanguage(session.language),
    session: {
      session_id: session.session_id,
      session_key: session.session_key || '',
      user_id: session.user_id || '',
      name: session.name,
      description: session.description || '',
      status: session.status,
      pc_client_metadata: session.pc_client_metadata ?? null,
    },
  };
}

function buildSessionContext(user: any, sessionId: string): any {
  const guest = guestPathsForSession(sessionId);
  if (guest) {
    const { skills, memories } = guestContextItems(guest.project.id);
    const sources = {
      language: 'zh',
      skills: skills.filter((skill: any) => guest.config.skill_ids.includes(skill.id)),
      memories: memories.filter((memory: any) => guest.config.memory_ids.includes(memory.id)),
    };
    return { body: formatBody(sources, undefined, { guestContextOnly: true }), sources, language: 'zh', guestContextOnly: true };
  }
  const sources = gatherSources(user, sessionId);
  if (!sources) return { body: '', sources: null, language: 'zh' };
  return { body: formatBody(sources), sources, language: normalizeLanguage(sources.language) };
}

/* List context items eligible for explicit guest selection, excluding personal context. */
export function guestContextItems(projectId: string) {
  return {
    skills: [...Skills.listBuiltin(), ...Skills.listForProject(projectId)].map(shapeSkillForContext),
    memories: [...BUILTIN_MEMORIES, ...Memories.listForProject(projectId)],
  };
}

// 新建 Session Wizard 用: 在 session 还没创建时, 用 issue + 输入框中的 name/desc + 勾选状态预览注入内容.
// excludedSkillIds / excludedMemoryIds: 用户在 Wizard Step 2 中取消勾选的 id 列表.
function buildIssueContextPreview(user: any, issueId: any, draftSession: any, excludedSkillIds: any, excludedMemoryIds: any, language?: any, options?: any): any {
  const issue = Issues.findById(issueId);
  if (!issue) return { body: '', sources: null };
  const issueSources = gatherIssueSources(user, issue, {
    skills: Array.isArray(excludedSkillIds) ? excludedSkillIds : [],
    memories: Array.isArray(excludedMemoryIds) ? excludedMemoryIds : [],
    pc_client_metadata: draftSession?.pc_client_metadata ?? null,
  });
  const sources = {
    ...issueSources,
    language: normalizeLanguage(language),
    session: draftSession ? {
      session_id: '(待创建)',
      name: draftSession.name || '(未命名)',
      description: draftSession.description || '',
      status: 'active',
      pc_client_metadata: draftSession.pc_client_metadata ?? null,
    } : null,
  };
  return { body: options?.includeBody === false ? '' : formatBody(sources), sources };
}

// 项目级 Session 预设用: 特殊 Issue 尚未创建时, 用一个草稿 issue 计算与普通
// Issue Session 一致的 skill/memory/context 预览, 但不落库。
function buildProjectIssueContextPreview(user: any, projectId: any, draftIssue: any, draftSession: any, excludedSkillIds: any, excludedMemoryIds: any, language: any, options?: any): any {
  const project = Projects.findById(projectId);
  if (!project) return { body: '', sources: null };
  const issue = {
    id: draftIssue?.id || '(待创建)',
    project_id: projectId,
    title: draftIssue?.title || '(待创建 Issue)',
    description: draftIssue?.description || '',
    status: draftIssue?.status || 'active',
    selected_skills: '[]',
    excluded_skills: '[]',
    use_worktree: 0,
    worktree_branch: '',
  };
  const issueSources = gatherIssueSources(user, issue, {
    skills: Array.isArray(excludedSkillIds) ? excludedSkillIds : [],
    memories: Array.isArray(excludedMemoryIds) ? excludedMemoryIds : [],
    pc_client_metadata: draftSession?.pc_client_metadata ?? null,
  });
  const sources = {
    ...issueSources,
    language: normalizeLanguage(language),
    session: draftSession ? {
      session_id: '(待创建)',
      name: draftSession.name || '(未命名)',
      description: draftSession.description || '',
      status: 'active',
      pc_client_metadata: draftSession.pc_client_metadata ?? null,
    } : null,
  };
  return { body: options?.includeBody === false ? '' : formatBody(sources), sources };
}

function buildResearchContextPreview(user: any, researchId: any, draftSession: any, excludedSkillIds: any, excludedMemoryIds: any, language?: any, options?: any): any {
  const research = Researches.findById(researchId);
  if (!research) return { body: '', sources: null };
  const researchSources = gatherResearchSources(user, research, {
    skills: Array.isArray(excludedSkillIds) ? excludedSkillIds : [],
    memories: Array.isArray(excludedMemoryIds) ? excludedMemoryIds : [],
    pc_client_metadata: draftSession?.pc_client_metadata ?? null,
  });
  const peers = Sessions.listAllByResearch(researchId).map(s => ({
    session_id: s.session_id,
    name: s.name,
    status: s.status,
    research_role: s.research_role,
    created_at: s.created_at,
  }));
  const sources = {
    ...researchSources,
    research_peers: peers,
    language: normalizeLanguage(language),
    session: draftSession ? {
      session_id: '(待创建)',
      name: draftSession.name || '(未命名)',
      description: draftSession.description || '',
      status: 'active',
      research_role: draftSession.role || 'research_assistant',
    } : null,
  };
  return { body: options?.includeBody === false ? '' : formatBody(sources), sources };
}

function buildSessionSelectionSnapshot(user: any, issueId: any, excludedSkillIds: any, excludedMemoryIds: any, options?: any): any {
  const draftSession = options?.pc_client_metadata ? { pc_client_metadata: options.pc_client_metadata } : null;
  const selected = buildIssueContextPreview(user, issueId, draftSession, excludedSkillIds, excludedMemoryIds).sources;
  const total = buildIssueContextPreview(user, issueId, draftSession, [], []).sources;
  return buildSelectionSnapshotFromSources(selected, total, excludedSkillIds, excludedMemoryIds);
}

function buildResearchSessionSelectionSnapshot(user: any, researchId: any, excludedSkillIds: any, excludedMemoryIds: any, options?: any): any {
  const draftSession = options?.pc_client_metadata ? { pc_client_metadata: options.pc_client_metadata } : null;
  const selected = buildResearchContextPreview(user, researchId, draftSession, excludedSkillIds, excludedMemoryIds).sources;
  const total = buildResearchContextPreview(user, researchId, draftSession, [], []).sources;
  return buildSelectionSnapshotFromSources(selected, total, excludedSkillIds, excludedMemoryIds);
}

// 用当前 live 数据 + 该 session 现存的勾选状态, 重新生成 selection snapshot.
// 用途: 已创建会话内新装/新加 skill|memory 后, 让新条目进入该会话的有效集合
// (会话的 snapshot 在创建时一次性冻结, 不刷新则新装的条目既不显示也不注入).
// 保留用户此前取消勾选的 id (session_excluded_skills/memories), 新条目默认启用.
// 仅 issue / research 两种 scope 可重建; 其它 scope 返回 null 由调用方兜底.
function regenerateSessionSelectionSnapshot(user: any, sessionId: string): any {
  const session = Sessions.findById(sessionId);
  if (!session) return null;
  const excludedSkillIds = parseStoredIdArray(session.session_excluded_skills);
  const excludedMemoryIds = parseStoredIdArray(session.session_excluded_memories);
  const options = { pc_client_metadata: session.pc_client_metadata ?? null };
  if (session.scope_type === 'research' && session.research_id) {
    return buildResearchSessionSelectionSnapshot(user, session.research_id, excludedSkillIds, excludedMemoryIds, options);
  }
  if (session.scope_type === 'issue' && session.issue_id) {
    return buildSessionSelectionSnapshot(user, session.issue_id, excludedSkillIds, excludedMemoryIds, options);
  }
  return null;
}

// =====================================================================
// 会话只记录「用了哪些」Skill / Memory (id 列表), 目录与正文一律按需读实时库:
//   - 列表: buildLiveSessionSelectionSnapshot() 用实时库重建, 再用记录里的 id 标记 enabled;
//   - 单条正文: resolveSessionContextItem() 按 id 现读 (面板点「浏览」时才调用).
// 这样新建 / 改名 / 改正文的 Skill 与 Memory 会立刻出现在老会话里, 不再被创建时的快照冻结.
// =====================================================================

// 用实时库拼出该会话可用的全部 Skill / Memory (不做勾选减法, 由调用方按「用过」过滤).
function gatherLiveSessionSources(user: any, session: any): any {
  if (!session) return null;
  const draftSession = { pc_client_metadata: session.pc_client_metadata ?? null };
  // includeBody=false: 只要条目列表, 不必把整段 prompt 文本拼出来.
  if (session.scope_type === 'research' && session.research_id) {
    return buildResearchContextPreview(user, session.research_id, draftSession, [], [], session.language, { includeBody: false }).sources;
  }
  if (session.scope_type === 'issue' && session.issue_id) {
    return buildIssueContextPreview(user, session.issue_id, draftSession, [], [], session.language, { includeBody: false }).sources;
  }
  return null;
}

// 「用过」= 存储快照里被选中的 id; 没有快照的老会话回落到 excluded 列的反面.
function sessionUsedSelection(session: any, live: any): { skills: Set<string>; memories: Set<string> } {
  const stored = normalizeSelectionSnapshot(session?.session_selection_snapshot);
  if (stored) {
    return {
      skills: new Set(stored.skills.map((sk: any) => sk.id)),
      // 记录里的旧目录 id 换成实时库里现存的那条, 项目知识才不会从「已注入」掉回「追加」
      // Swap stale directory ids for the live copy so project knowledge stays injected
      memories: new Set(stored.memories.map((m: any) => liveMemoryId(m.id) || m.id)),
    };
  }
  const exSkills = new Set(parseStoredIdArray(session?.session_excluded_skills));
  const exMemories = new Set(parseStoredIdArray(session?.session_excluded_memories).map((id: string) => liveMemoryId(id) || id));
  return {
    skills: new Set((live?.skills || []).map((sk: any) => sk.id).filter((id: string) => !exSkills.has(id))),
    memories: new Set((live?.memories || []).map((m: any) => m.id).filter((id: string) => !exMemories.has(id))),
  };
}

// 记录里的 memory id 若在实时库已不存在 (项目知识随创建者 id 迁移过目录), 换成同项目同 slug 的现存那条.
// A recorded memory id that no longer resolves (project knowledge moved with its owner id)
// is swapped for the live memory with the same project and slug; null when nothing live matches.
function liveMemoryId(id: any): string | null {
  const raw = typeof id === 'string' ? id : '';
  if (!raw) return null;
  try {
    if (Memories.findById(raw)) return raw;
    const sibling = Memories.findProjectMemorySibling(raw);
    return sibling && sibling.id ? String(sibling.id) : null;
  } catch {
    return null;
  }
}

// 注入用: 保留记录里「用过」的条目, 内容取实时库 (记录里已删除的条目自动消失).
// mapUsedId 可选: 把记录里的 id 换算成实时库 id 后再比对 (见 liveMemoryId).
// mapUsedId (optional) rewrites recorded ids to their live counterparts before matching.
function keepUsedContextItems(liveItems: any, usedItems: any, mapUsedId: ((id: string) => string | null) | null = null): any[] {
  const usedIds = new Set<string>();
  for (const it of Array.isArray(usedItems) ? usedItems : []) {
    const id = it && it.id ? String(it.id) : '';
    if (!id) continue;
    usedIds.add(id);
    // ✨ 旧目录 id 追加映射后的实时 id, 实时列表里任一命中即视为「用过」
    // ✨ Also add the mapped live id so either form counts as used against the live list
    const mapped = mapUsedId ? mapUsedId(id) : null;
    if (mapped) usedIds.add(mapped);
  }
  return (Array.isArray(liveItems) ? liveItems : []).filter((it: any) => it && usedIds.has(String(it.id)));
}

// 实时重建展示快照: 全量目录取实时库, 勾选状态取会话记录. 不落库.
function buildLiveSessionSelectionSnapshot(user: any, session: any): any {
  const live = gatherLiveSessionSources(user, session);
  if (!live) return null;
  const used = sessionUsedSelection(session, live);
  // 只用记录里「用过」的条目, 新加的默认不勾选, 由用户点「追加」再引入.
  const skills = (live.skills || []).filter((sk: any) => used.skills.has(sk.id));
  const memories = (live.memories || []).filter((m: any) => used.memories.has(m.id));
  return buildSelectionSnapshotFromSources({ skills, memories }, live, [], []);
}

// 强调 / 追加成功后的持久化: 面板列表的 enabled 来自会话的 selection snapshot,
// 只在运行时注入而不落库的话, 关掉弹窗再打开又会回到「追加」(用户 2026-11-15 反馈).
// 用实时目录重建展示快照, 再把成功注入的 id 标成 enabled —— 这样会话创建后才新增的
// skill / memory 也能正确合并, 不依赖旧快照里是否已有该条目.
function markSessionSelectionEnabled(user: any, session: any, kind: 'skill' | 'memory', ids: string[]): boolean {
  const wanted = new Set<string>();
  for (const id of Array.isArray(ids) ? ids : []) {
    const raw = String(id || '');
    if (!raw) continue;
    wanted.add(raw);
    // 旧目录 id 追加实时 id, 才能和 all_memories 里的现行条目对上
    // Also add the live id so a pre-migration id matches the current all_memories entry
    const live = kind === 'memory' ? liveMemoryId(raw) : null;
    if (live) wanted.add(live);
  }
  const sessionId = session?.session_id ? String(session.session_id) : '';
  if (!sessionId || wanted.size === 0) return false;
  const snapshot = buildLiveSessionSelectionSnapshot(user, session);
  if (!snapshot) return false;
  const listKey = kind === 'skill' ? 'skills' : 'memories';
  const allKey = kind === 'skill' ? 'all_skills' : 'all_memories';
  const selected = Array.isArray(snapshot[listKey]) ? snapshot[listKey] : [];
  const selectedIds = new Set(selected.map((it: any) => it && it.id).filter(Boolean));
  let changed = false;
  for (const item of Array.isArray(snapshot[allKey]) ? snapshot[allKey] : []) {
    if (!item || !wanted.has(String(item.id))) continue;
    item.enabled = true;
    if (!selectedIds.has(item.id)) {
      selected.push({ ...item });
      selectedIds.add(item.id);
    }
    changed = true;
  }
  if (!changed) return false;
  snapshot[listKey] = selected;
  Sessions.updateSelectionSnapshot(sessionId, JSON.stringify(snapshot));
  return true;
}

// 按 id 现读单条 Skill / Memory 正文 (user / project / builtin / 本任务知识 都走同一条实时路径).
function resolveSessionContextItem(user: any, session: any, kind: string, itemId: string): any {
  if (!itemId) return null;
  const live = gatherLiveSessionSources(user, session);
  if (!live) return null;
  const pool = kind === 'skill' ? (live.skills || []) : (live.memories || []);
  // 旧目录 id 先换成实时 id 再在实时列表里找, 老快照里的项目知识仍可浏览 / 强调
  // Resolve a stale directory id to its live counterpart so old snapshots stay browsable
  const wantedId = kind === 'memory' ? (liveMemoryId(itemId) || itemId) : itemId;
  const hit = pool.find((it: any) => it && it.id === wantedId);
  if (!hit) return null;
  return {
    id: hit.id,
    scope: hit.scope,
    name: hit.name,
    description: hit.description || '',
    body: typeof hit.body === 'string' ? hit.body : '',
  };
}

function disabledIdsFromStoredSelection(storedSelection: any, rawSelection: any, allKey: string, excludedKey: string): string[] | null {
  if (!storedSelection) return null;
  const rawAll = rawSelection && Array.isArray(rawSelection[allKey]) ? rawSelection[allKey] : null;
  if (rawAll && rawAll.length > 0) {
    return (Array.isArray(storedSelection[allKey]) ? storedSelection[allKey] : [])
      .filter((item: any) => item && item.enabled === false)
      .map((item: any) => item.id);
  }
  return Array.isArray(storedSelection[excludedKey]) ? storedSelection[excludedKey] : [];
}

function builtinSkillDefaultExclusions(currentSources: any, storedSelection: any): string[] {
  const currentBuiltinIds = (currentSources?.skills || [])
    .filter((sk: any) => sk && sk.scope === 'builtin')
    .map((sk: any) => sk.id);
  if (!storedSelection) return currentBuiltinIds;
  const represented = new Set((storedSelection.all_skills || []).map((sk: any) => sk.id));
  return currentBuiltinIds.filter((id: string) => !represented.has(id));
}

// 新建 Session Wizard 默认勾选状态:
// 同一 Issue 下若已有非删除 Session, 继承最新创建 Session 的 skill/memory 勾选状态.
// 当前已不可用的 id 会被过滤; 新增的 skill/memory 默认保持勾选.
function buildIssueSelectionDefaults(user: any, issueId: any, precomputedSources?: any): any {
  const issue = Issues.findById(issueId);
  if (!issue) return { inherited: false, source_session: null, model: null, excluded_skill_ids: [], excluded_memory_ids: [] };

  const currentSources = precomputedSources || gatherIssueSources(user, issue, { skills: [], memories: [] });
  const currentSkillIds = new Set<string>((currentSources.skills || []).map((sk: any) => sk.id));
  const currentMemoryIds = new Set<string>((currentSources.memories || []).map((memory: any) => memory.id));

  const latest = Sessions.findLatestReusableSelectionForIssue(issueId);
  if (!latest) {
    return {
      inherited: false,
      source_session: null,
      // 当前 issue 内"上次所选模型" = 该 issue 最近一次 Session 的 model; 严格限定在当前 issue,
      // 不跨 issue/项目, 新建项目(无历史 Session)此值为 null → 由前端按 项目默认>全局默认 回落.
      model: null,
      excluded_skill_ids: uniqueAllowedIds(builtinSkillDefaultExclusions(currentSources, null), currentSkillIds),
      excluded_memory_ids: [],
    };
  }

  const rawSelection = parseJsonObject(latest.session_selection_snapshot);
  const storedSelection = normalizeSelectionSnapshot(rawSelection);
  const snapshotSkillExclusions = disabledIdsFromStoredSelection(storedSelection, rawSelection, 'all_skills', 'excluded_skill_ids');
  const snapshotMemoryExclusions = disabledIdsFromStoredSelection(storedSelection, rawSelection, 'all_memories', 'excluded_memory_ids');

  const excludedSkillIds = uniqueAllowedIds(
    [
      ...(snapshotSkillExclusions === null ? parseStoredIdArray(latest.session_excluded_skills) : snapshotSkillExclusions),
      ...builtinSkillDefaultExclusions(currentSources, storedSelection),
    ],
    currentSkillIds,
  );
  const excludedMemoryIds = uniqueAllowedIds(
    snapshotMemoryExclusions === null ? parseStoredIdArray(latest.session_excluded_memories) : snapshotMemoryExclusions,
    currentMemoryIds,
  );

  return {
    inherited: true,
    source_session: {
      session_id: latest.session_id,
      name: latest.name,
      created_at: latest.created_at,
      last_active: latest.last_active,
      selection_snapshot_at: latest.session_selection_snapshot_at || null,
    },
    // 当前 issue 内"上次所选模型": 该 issue 最近一次 Session 的 model.
    model: typeof latest.model === 'string' && latest.model.trim() ? latest.model.trim() : null,
    excluded_skill_ids: excludedSkillIds,
    excluded_memory_ids: excludedMemoryIds,
  };
}

function buildResearchSelectionDefaults(user: any, researchId: any, precomputedSources?: any): any {
  const research = Researches.findById(researchId);
  if (!research) return { inherited: false, source_session: null, model: null, project_default_model: null, excluded_skill_ids: [], excluded_memory_ids: [] };

  const currentSources = precomputedSources || gatherResearchSources(user, research, { skills: [], memories: [] });
  const currentSkillIds = new Set<string>((currentSources.skills || []).map((sk: any) => sk.id));
  const currentMemoryIds = new Set<string>((currentSources.memories || []).map((memory: any) => memory.id));

  // research-agent-team-modal 没有 project 上下文, 这里顺带回传项目级默认模型偏好, 供前端按
  // (当前 research 上次所选 > 项目默认 > 全局默认) 三级链路预填模型.
  const researchProject = research?.project_id ? Projects.findById(research.project_id) : null;
  const projectDefaultModel = (typeof researchProject?.default_model === 'string' && researchProject.default_model.trim())
    ? researchProject.default_model.trim()
    : null;

  const latest = Sessions.findLatestReusableSelectionForResearch(researchId);
  if (!latest) {
    return {
      inherited: false,
      source_session: null,
      model: null,
      project_default_model: projectDefaultModel,
      excluded_skill_ids: uniqueAllowedIds(builtinSkillDefaultExclusions(currentSources, null), currentSkillIds),
      excluded_memory_ids: [],
    };
  }

  const rawSelection = parseJsonObject(latest.session_selection_snapshot);
  const storedSelection = normalizeSelectionSnapshot(rawSelection);
  const snapshotSkillExclusions = disabledIdsFromStoredSelection(storedSelection, rawSelection, 'all_skills', 'excluded_skill_ids');
  const snapshotMemoryExclusions = disabledIdsFromStoredSelection(storedSelection, rawSelection, 'all_memories', 'excluded_memory_ids');

  const excludedSkillIds = uniqueAllowedIds(
    [
      ...(snapshotSkillExclusions === null ? parseStoredIdArray(latest.session_excluded_skills) : snapshotSkillExclusions),
      ...builtinSkillDefaultExclusions(currentSources, storedSelection),
    ],
    currentSkillIds,
  );
  const excludedMemoryIds = uniqueAllowedIds(
    snapshotMemoryExclusions === null ? parseStoredIdArray(latest.session_excluded_memories) : snapshotMemoryExclusions,
    currentMemoryIds,
  );

  return {
    inherited: true,
    source_session: {
      session_id: latest.session_id,
      name: latest.name,
      created_at: latest.created_at,
      last_active: latest.last_active,
      selection_snapshot_at: latest.session_selection_snapshot_at || null,
    },
    // 当前 research 内"上次所选模型": 该 research 最近一次 Session 的 model.
    model: typeof latest.model === 'string' && latest.model.trim() ? latest.model.trim() : null,
    project_default_model: projectDefaultModel,
    excluded_skill_ids: excludedSkillIds,
    excluded_memory_ids: excludedMemoryIds,
  };
}

function buildProjectIssueSelectionDefaults(user: any, projectId: any, draftIssue: any, precomputedSources?: any): any {
  const project = Projects.findById(projectId);
  if (!project) return { inherited: false, source_session: null, excluded_skill_ids: [], excluded_memory_ids: [] };
  const issue = {
    id: draftIssue?.id || '(待创建)',
    project_id: projectId,
    title: draftIssue?.title || '(待创建 Issue)',
    description: draftIssue?.description || '',
    status: draftIssue?.status || 'active',
    selected_skills: '[]',
    excluded_skills: '[]',
    use_worktree: 0,
    worktree_branch: '',
  };
  const currentSources = precomputedSources || gatherIssueSources(user, issue, { skills: [], memories: [] });
  const currentSkillIds = new Set<string>((currentSources.skills || []).map((sk: any) => sk.id));
  return {
    inherited: false,
    source_session: null,
    excluded_skill_ids: uniqueAllowedIds(builtinSkillDefaultExclusions(currentSources, null), currentSkillIds),
    excluded_memory_ids: [],
  };
}

function wrapUserMessage(body: string, userMessage: any, language: any): string {
  if (!body) return userMessage;
  const heading = normalizeLanguage(language) === 'en' ? QuestionTitle.en : QuestionTitle.zh;
  return `${body}\n\n---\n\n${heading}\n${userMessage}`;
}

export {
  buildSessionContext,
  buildIssueContextPreview,
  buildProjectIssueContextPreview,
  buildSessionSelectionSnapshot,
  buildIssueSelectionDefaults,
  buildProjectIssueSelectionDefaults,
  buildResearchContextPreview,
  buildResearchSessionSelectionSnapshot,
  buildResearchSelectionDefaults,
  regenerateSessionSelectionSnapshot,
  buildLiveSessionSelectionSnapshot,
  markSessionSelectionEnabled,
  resolveSessionContextItem,
  wrapUserMessage,
  gatherIssueSources,
  stripContextItemBodies,
};
