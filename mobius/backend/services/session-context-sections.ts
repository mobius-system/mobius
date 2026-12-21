/**
 * session-context-sections.ts — 首轮注入上下文的文本块目录 (零依赖, 前后端共用).
 *
 * 每个文本块 = 一个独立的 defineSection 常量: 标题 (zh/en) + 由标题派生的整行匹配正则 +
 * 中英两个构建器, 全部内聚在同一对象里, 块与块之间零引用。改一个块只动它自己的 const。
 *
 *  - 生成侧: services/session-context.ts 的 formatBody 按 SESSION_SECTIONS 顺序逐块 build,
 *    段间统一 '\n\n' 连接 (个别块用 tightNext / doubleGap 复刻历史格式, 见各块注释)。
 *  - 匹配侧: 前端 viewer/initial-context.ts import 本文件, 用同一份 title/pattern 做
 *    「有序锚点扫描」把历史会话里的初始消息切块渲染 (初始卡片)。标题与正则同源派生,
 *    生成器改文案后正则自动跟随, 不存在两处维护。
 *
 * 约束: 本文件除类型外禁止任何 import (不碰 fs/db/config), 保证浏览器端可直接打包。
 */

// ── md: f-string + dedent 的 tagged template ──────────────────────────────
// 模板里可以按代码缩进书写, 输出自动剥掉静态行的公共缩进; 首尾空行清理;
// 「整行只有一个插值且值为空」的行整行折叠 (条件字段不残留空行)。
// 插值展开的内容不参与缩进计算也不被剥缩进 (替换发生在剥缩进之后), indent() 的两空格原样保留。
const SENTINEL = '\u0000';

export function md(strings: TemplateStringsArray, ...values: unknown[]): string {
  const sentinelOf = (i: number) => `${SENTINEL}${i}${SENTINEL}`;
  const text = strings.reduce((acc, s, i) => acc + s + (i < values.length ? sentinelOf(i) : ''), '');
  const sentinelRe = new RegExp(SENTINEL + '(\\d+)' + SENTINEL, 'g');
  const lines = text.split('\n');
  // 公共缩进: 统计「纯空白行」以外所有行的前导空白 (含插值宿主行 —— 宿主缩进就是代码缩进)。
  let commonIndent = Infinity;
  for (const line of lines) {
    if (!line.replace(sentinelRe, '').trim() && !sentinelRe.test(line)) continue;
    sentinelRe.lastIndex = 0;
    commonIndent = Math.min(commonIndent, line.match(/^[ \t]*/)![0].length);
  }
  if (!Number.isFinite(commonIndent)) commonIndent = 0;
  const stripped = lines.map((line) => line.slice(Math.min(commonIndent, line.match(/^[ \t]*/)![0].length)));
  // 空插值整行折叠: 行内只有哨兵 + 空白, 且所有对应值都为空白 → 删行
  const collapsed: string[] = [];
  for (const line of stripped) {
    const ids = [...line.matchAll(sentinelRe)].map((m) => Number(m[1]));
    const hasStatic = line.replace(sentinelRe, '').trim().length > 0;
    if (!hasStatic && ids.length > 0 && ids.every((id) => !String(values[id] ?? '').trim())) continue;
    collapsed.push(line.replace(sentinelRe, (_full: string, id: string) => String(values[Number(id)] ?? '')));
  }
  // 去首尾空行
  while (collapsed.length > 0 && collapsed[0].trim() === '') collapsed.shift();
  while (collapsed.length > 0 && collapsed[collapsed.length - 1].trim() === '') collapsed.pop();
  return collapsed.join('\n');
}

function indent(text: unknown, prefix = '  '): string {
  return String(text || '').split('\n').map((l) => prefix + l).join('\n');
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ── 块定义 ────────────────────────────────────────────────────────────────

export interface SectionEnv {
  port: number | string;
  hiddenFolderName: string;
  skillsSubdir: string;
}

// 构建器上下文: gather 出的 sources 原样 + formatBody 注入的服务端预计算字段。
// 注入字段的存在让本文件的 build 保持纯函数 (同样的 ctx → 同样的文本)。
export interface SectionCtx {
  user?: any;
  project?: any;
  issue?: any;
  research?: any;
  session?: any;
  skills?: any[];
  memories?: any[];
  research_peers?: any[];
  language?: 'zh' | 'en';
  env?: SectionEnv;
  builtin_memories?: any[];
  worktree_is_repo_root?: boolean;
  pc_task_mode_prompt_zh?: string;
  pc_task_mode_prompt_en?: string;
  session_is_assistant?: boolean;
  // 旧会话转接资料路径 (pendingTransferPaths 预解析的绝对路径); 空则转接段整段缺席
  // Resolved transfer bundle paths; absent means no transfer for this session
  transfer?: { full: string | null; user_messages: string | null; metadata: string | null } | null;
  [key: string]: any;
}

export interface SectionTitles {
  zh: string;
  en: string;
  zhAlt?: string;
  enAlt?: string;
}

export type SectionBuild = (c: SectionCtx, t: SectionTitles) => string | null;

export interface SectionDef {
  key: string;
  title: SectionTitles;
  build: { zh: SectionBuild; en: SectionBuild };
  // 本块与前一块的连接符 (默认 '\n\n')。tightNext='\n' 复刻旧版 completionFlag 与
  // Issue/Session 段之间无空行的历史格式; doubleGap='\n\n\n' 复刻 pcTaskMode 段前双空行。
  tightNext?: boolean;
  doubleGap?: boolean;
  pattern: { zh: RegExp; en: RegExp };
}

function titlePattern(titles: SectionTitles, lang: 'zh' | 'en'): RegExp {
  const primary = titles[lang];
  const alt = lang === 'zh' ? titles.zhAlt : titles.enAlt;
  const body = alt ? `${escapeRegExp(primary)}|${escapeRegExp(alt)}` : escapeRegExp(primary);
  return new RegExp(`^(?:${body})$`, 'm');
}

export function defineSection(def: Omit<SectionDef, 'pattern'>): SectionDef {
  return {
    ...def,
    pattern: {
      zh: titlePattern(def.title, 'zh'),
      en: titlePattern(def.title, 'en'),
    },
  };
}

// ── 各文本块 (每块一个 const, 互不引用) ────────────────────────────────────

/*
 * 旧会话转接: 仅转接会话渲染 (ctx.transfer 为空即整段缺席, 平时不出现在任何会话里)。
 * 前言 (说明行 + 资料路径 + 阅读指引) 作为普通 section 参与拼装, 在 SYSTEM_PROMPT_SECTION_KEYS
 * 里 → 随 formatBody 的标记开关进系统提示词; 前端初始卡片按本目录标题把它切成命名分块。
 * Session transfer: renders only for transferred sessions; the preamble joins
 * the hoisted system prompt and the initial card shows it as a named block.
 */
export const TransferSection = defineSection({
  key: 'transfer',
  title: { zh: '## 旧会话转接', en: '## Session Transfer' },
  build: {
    zh: (c, t) => {
      const lines = transferPathLines(c.transfer);
      if (!lines) return null;
      return [
        t.zh,
        '这是一个从旧会话转接而来的新会话。',
        '',
        '旧会话的转接资料保存在以下文件：',
        '',
        ...lines,
        '',
        '开始执行前，请先读取旧会话元数据和用户消息，理解用户目标、后续补充及最后要求。',
        '需要了解之前 Agent 已完成的工作、工具调用、命令输出或文件修改时，再读取完整记录。',
        '完整记录较长时可以分段读取，并优先检查文件尾部的最新卡片。',
        '不要修改或删除以上转接文件。',
      ].join('\n');
    },
    en: (c, t) => {
      const lines = transferPathLines(c.transfer);
      if (!lines) return null;
      return [
        t.en,
        'This session continues from an older one.',
        '',
        'The transfer bundle is stored in these files:',
        '',
        ...lines,
        '',
        'Before starting, read the old-session metadata and user messages to understand the goals, follow-ups and latest requirements.',
        'Read the full record only when you need prior agent work, tool calls, command output or file changes.',
        'The full record can be long; read it in chunks and check the newest cards at the tail first.',
        'Do not modify or delete the transfer files above.',
      ].join('\n');
    },
  },
});

// 转接资料路径行 (编号列表); 路径由 pendingTransferPaths 预解析为绝对路径, 这里只排版。
// Numbered bundle path lines; paths arrive pre-resolved, this only formats them.
function transferPathLines(transfer: any): string[] | null {
  if (!transfer || typeof transfer !== 'object') return null;
  const lines = [
    transfer.full ? `1. 完整记录：\`${transfer.full}\`` : null,
    transfer.user_messages ? `2. 仅用户消息：\`${transfer.user_messages}\`` : null,
    transfer.metadata ? `3. 旧会话元数据：\`${transfer.metadata}\`` : null,
  ].filter(Boolean) as string[];
  return lines.length > 0 ? lines : null;
}

const ISSUE_STATUS_LABELS: Record<string, string> = { active: '开放', in_progress: '进行中', completed: '已解决', open: '开放' };
const RESEARCH_STATUS_LABELS: Record<string, string> = { active: '开放', completed: '已完成' };
const SESSION_STATUS_LABELS: Record<string, string> = { active: '进行中', archived: '已归档', completed: '已完成' };
const ISSUE_STATUS_LABELS_EN: Record<string, string> = { active: 'Open', in_progress: 'In Progress', completed: 'Resolved', open: 'Open' };
const RESEARCH_STATUS_LABELS_EN: Record<string, string> = { active: 'Open', completed: 'Completed' };
const SESSION_STATUS_LABELS_EN: Record<string, string> = { active: 'In Progress', archived: 'Archived', completed: 'Completed' };

export const HeaderSection = defineSection({
  key: 'header',
  title: {
    zh: '以下信息描述了你正在协助的用户、当前Project、Issue/Research 与 Session.',
    en: 'The following describes the user you are assisting, and the Project, Issue/Research, and Session this work belongs to.',
  },
  build: {
    zh: (_c, t) => t.zh,
    en: (_c, t) => md`
      ${t.en}
      Use it to calibrate how you address the user and the scope of your work; do not ask for fields already listed here.
    `,
  },
});

export const UserSection = defineSection({
  key: 'user',
  title: { zh: '## 用户', en: '## User' },
  build: {
    zh: (c, t) => !c.user ? null : md`
      ${t.zh}
      - 姓名: ${c.user.display_name || c.user.username}
      - 角色: ${c.user.role === 'admin' ? '管理员' : c.user.role === 'developer' ? '开发者' : '成员'}
      - 倾向语言: 中文
    `,
    en: (c, t) => !c.user ? null : md`
      ${t.en}
      - Name: ${c.user.display_name || c.user.username}
      - Role: ${c.user.role === 'admin' ? 'Admin' : c.user.role === 'developer' ? 'Developer' : 'Member'}
      - Language Preference: English
    `,
  },
});

export const ProjectSection = defineSection({
  key: 'project',
  title: { zh: '## 项目', en: '## Project' },
  build: {
    zh: (c, t) => !c.project ? null : md`
      ${t.zh}
      - 名称: ${c.project.name}
      ${c.project.description ? `- 描述:\n${indent(c.project.description)}` : ''}
    `,
    en: (c, t) => !c.project ? null : md`
      ${t.en}
      - Name: ${c.project.name}
      ${c.project.description ? `- Description:\n${indent(c.project.description)}` : ''}
    `,
  },
});

export const ResearchSection = defineSection({
  key: 'research',
  title: { zh: '## Research', en: '## Research' },
  build: {
    zh: (c, t) => !c.research ? null : md`
      ${t.zh}
      - ID: ${c.research.id}
      - 标题: ${c.research.title}
      - 状态: ${RESEARCH_STATUS_LABELS[c.research.status] || c.research.status || '未知'}
      ${c.research.description ? `- 描述:\n${indent(c.research.description)}` : ''}
    `,
    en: (c, t) => !c.research ? null : md`
      ${t.en}
      - ID: ${c.research.id}
      - Title: ${c.research.title}
      - Status: ${RESEARCH_STATUS_LABELS_EN[c.research.status] || c.research.status || 'Unknown'}
      ${c.research.description ? `- Description:\n${indent(c.research.description)}` : ''}
    `,
  },
});

export const BlackboardSection = defineSection({
  key: 'blackboard',
  title: { zh: '## Research Blackboard', en: '## Research Blackboard' },
  build: {
    zh: (c, t) => {
      if (!(c.research && c.research.id)) return null;
      const sessionId = c.session?.session_id && c.session.session_id !== '(待创建)' ? c.session.session_id : '';
      return md`
        ${t.zh}
        请通过命令行读写黑板：
        - 读取：\`research_blackboard_read --from=${sessionId || '<self_id>'} --research=${c.research.id}\` （禁止轮询，有更新时系统会通知你）
        - 写入：\`research_blackboard_write --from=${sessionId || '<self_id>'} --research=${c.research.id} "研究进展或需要同步的信息"\`
        - 写入（定向）（不建议使用，除非用户强烈要求）：\`research_blackboard_write --from=${sessionId || '<self_id>'} --research=${c.research.id} --limit-receiver --receiver=<receiver_id> "研究进展或需要同步的信息"\`
      `;
    },
    en: (c, t) => {
      if (!(c.research && c.research.id)) return null;
      const sessionId = c.session?.session_id && c.session.session_id !== '(待创建)' ? c.session.session_id : '';
      return md`
        ${t.en}
        Use the CLI to read and write the Blackboard:
        - Read: \`research_blackboard_read --from=${sessionId || '<self_id>'} --research=${c.research.id}\` (do not poll; the system notifies you when there are updates)
        - Write: \`research_blackboard_write --from=${sessionId || '<self_id>'} --research=${c.research.id} "progress or findings to share"\`
        - Targeted write (discouraged unless the user strongly requires it): \`research_blackboard_write --from=${sessionId || '<self_id>'} --research=${c.research.id} --limit-receiver --receiver=<receiver_id> "progress or findings to share"\`
      `;
    },
  },
});

export const PeersSection = defineSection({
  key: 'peers',
  title: { zh: '## 已有 Research Sessions', en: '## Existing Research Sessions' },
  build: {
    zh: (c, t) => {
      if (!Array.isArray(c.research_peers) || c.research_peers.length === 0) return null;
      return md`
        ${t.zh}
        ${c.research_peers.map((p) => `- ${p.research_role || 'unknown'}: session_id=${p.session_id}, name=${p.name}, status=${p.status}`).join('\n')}
      `;
    },
    en: (c, t) => {
      if (!Array.isArray(c.research_peers) || c.research_peers.length === 0) return null;
      return md`
        ${t.en}
        ${c.research_peers.map((p) => `- ${p.research_role || 'unknown'}: session_id=${p.session_id}, name=${p.name}, status=${p.status}`).join('\n')}
      `;
    },
  },
});

function memoryItems(c: SectionCtx): any[] {
  return [...(c.builtin_memories || []), ...(Array.isArray(c.memories) ? c.memories : [])];
}

// 单条记忆的行序列, 与旧版逐 push 对齐:
// `### 名` ["> 描述"] '' body '' (['---' ''] 仅非末条)
function memoryLines(m: any, isLast: boolean): string[] {
  const lines: string[] = [`### ${m.name}`];
  if (m.description) lines.push(`> ${m.description}`);
  lines.push('');
  lines.push(String(m.body || '').replace(/\r\n/g, '\n').trimEnd());
  lines.push('');
  if (!isLast) {
    lines.push('---');
    lines.push('');
  }
  return lines;
}

function knowledgeHintLines(c: SectionCtx, lang: 'zh' | 'en'): string[] {
  if (!(c.project && c.project.bind_path)) return [];
  const pkPath = `${c.project.bind_path}/${c.env?.hiddenFolderName}/project_knowledge.md`;
  const ikPath = (c.issue && c.issue.id)
    ? `${c.project.bind_path}/${c.env?.hiddenFolderName}/issue_knowledge/${c.issue.id}/issue_knowledge.md`
    : '';
  if (ikPath) {
    return lang === 'zh' ? [
      '此外，如果需要记住一些信息供未来使用，请写入对应的知识文件（不要写入 ~/.codex 或 ~/.claude）：',
      `- 如果是项目通用知识（整体事实、通用做法、跨任务可复用的经验，写入 project_knowledge 的内容务必非常非常精简、克制）→ \`${pkPath}\`；`,
      `- 如果是仅与当前任务相关、通用性有限的知识，写入 issue_knowledge（简洁、不要废话） → \`${ikPath}\`；`,
      `无论记录在哪里，都要记住：必须按照功能模块作为索引，分门别类写入。绝不允许记流水账。发现过时的、矛盾的知识，直接清除！`,
    ] : [
      'Additionally, if you need to remember information for future sessions, write it to the appropriate knowledge file (do not write to ~/.codex or ~/.claude):',
      `- For project-wide general knowledge (overall facts, common practices, cross-task reusable experience; keep what you write into project_knowledge concise and restrained) → \`${pkPath}\`;`,
      `- For knowledge relevant only to the current task with limited generality, write to issue_knowledge → \`${ikPath}\`;`,
      `No matter where the knowledge are kept, remember: they must be indexed by functional module and written in categories. Never allow diary-like knowledge record. If outdated or contradictory knowledge is found, remove it immediately!`,
    ];
  }
  return lang === 'zh' ? [
    `此外，如果需要记住一些信息供未来使用，请写入 ${c.project.bind_path}/${c.env?.hiddenFolderName}/project_knowledge.md，不要写入 ~/.codex 或者 ~/.claude。`,
  ] : [
    `Additionally, if you need to remember information for future sessions, please write to ${c.project.bind_path}/${c.env?.hiddenFolderName}/project_knowledge.md, do not write to ~/.codex or ~/.claude.`,
  ];
}

export const MemorySection = defineSection({
  key: 'memory',
  title: { zh: '## 持久 Memory', en: '## Persistent Memory' },
  build: {
    zh: (c, t) => {
      const all = memoryItems(c);
      if (all.length === 0) return null;
      const lines: string[] = [t.zh, '本用户与项目积累的长期事实 / 偏好如下. 视作已知信息.', ''];
      all.forEach((m, idx) => lines.push(...memoryLines(m, idx === all.length - 1)));
      lines.push(...knowledgeHintLines(c, 'zh'));
      return lines.join('\n').replace(/\n$/, '');
    },
    en: (c, t) => {
      const all = memoryItems(c);
      if (all.length === 0) return null;
      const lines: string[] = [t.en, 'Long-term facts / preferences accumulated for this user and project are listed below. Treat them as known information.', ''];
      all.forEach((m, idx) => lines.push(...memoryLines(m, idx === all.length - 1)));
      lines.push(...knowledgeHintLines(c, 'en'));
      return lines.join('\n').replace(/\n$/, '');
    },
  },
});

export const SkillsSection = defineSection({
  key: 'skills',
  title: { zh: '## 必要 Skill', en: '## Required Skills' },
  build: {
    zh: (c, t) => {
      if (!c.skills || c.skills.length === 0) return null;
      const lines: string[] = [t.zh, '以下Skill与当前问题可能有关，在解决问题之前，你必须根据实际需要，有选择性地理解并学习以下skill', ''];
      for (const sk of c.skills) {
        lines.push(`- **${sk.name}**`);
        lines.push(`  - 路径: \`${sk.dirName ? `${c.env?.skillsSubdir}/${sk.dirName}/SKILL.md` : '(未知路径)'}\``);
        if (sk.description) lines.push(`  - 简介: ${sk.description}`);
      }
      return lines.join('\n');
    },
    en: (c, t) => {
      if (!c.skills || c.skills.length === 0) return null;
      const lines: string[] = [t.en, 'Before solving the problem, you can read and learn the following skills according to your need.', ''];
      for (const sk of c.skills) {
        lines.push(`- **${sk.name}**`);
        lines.push(`  - Path: \`${sk.dirName ? `${c.env?.skillsSubdir}/${sk.dirName}/SKILL.md` : '(unknown path)'}\``);
        if (sk.description) lines.push(`  - Summary: ${sk.description}`);
      }
      return lines.join('\n');
    },
  },
});

export const WorktreeSection = defineSection({
  key: 'worktree',
  title: {
    zh: '## Git Worktree 工作区 (必读, 任务开始前优先执行)',
    en: '## Git Worktree Workspace (must read, do this first before starting the task)',
    zhAlt: '## Git Worktree 设置',
    enAlt: '## Git Worktree Setup',
  },
  build: {
    zh: (c, t) => {
      const wt = (c.issue && c.issue.use_worktree && c.project && c.project.bind_path)
        ? { root: c.project.bind_path, branch: c.issue.worktree_branch }
        : null;
      if (!wt) return null;
      if (!c.worktree_is_repo_root) {
        return md`
          ${t.zhAlt}
          本 Issue 勾选了 git worktree，但项目绑定路径 \`${wt.root}\` 当前不是 Git 仓库根。平台已忽略 git worktree 选项。
          请直接在普通工作目录 \`${wt.root}\` 内完成任务，不要创建或切换 git worktree。
        `;
      }
      const wtPath = `${wt.root}/${wt.branch}`;
      return md`
        ${t.zh}
        本 Issue 启用 git worktree. 仓库根: \`${wt.root}\` ; 你的工作区: \`${wtPath}\` (分支 \`${wt.branch}\`).
        平台只创建了该路径下的空占位目录, **真正的 git worktree 需要你来创建**.

        ### 第一步 (任何任务动作之前)
        在仓库根把占位目录初始化为 git worktree, 创建并检出分支, 然后进入工作区:

        \`\`\`bash
        ${`cd "${wt.root}"`}
        ${`rm -rf "${wtPath}"   # 平台占位空目录; git worktree add 不接受已存在目录`}
        ${`git worktree add -b "${wt.branch}" "${wtPath}" 2>/dev/null \\`}
        ${`  || git worktree add "${wtPath}" "${wt.branch}"   # 分支已存在则复用`}
        ${`cd "${wtPath}"`}
        \`\`\`

        此后所有代码改动都在该 worktree 内进行. (备注：可能存在不止一个git仓库，请随机应变）

        ${c.session_is_assistant ? '### 任务完成时 (成功或失败)' : '### 任务完成时 (成功或失败, 在运行下方命令之前必须做)'}
        ${`把分支 \`${wt.branch}\` 合并到 \`agent_smart_dev\` 分支:`}

        \`\`\`bash
        ${`cd "${wtPath}"`}
        ${`git add -A && git commit -m "task: ${wt.branch}" || true`}
        ${`cd "${wt.root}"`}
        git show-ref --verify --quiet refs/heads/agent_smart_dev || git branch agent_smart_dev
        git checkout agent_smart_dev
        ${`git merge "${wt.branch}"`}
        \`\`\`

        若合并有冲突, 必须解决全部冲突后再完成合并; 合并完成后重新运行测试验证需求是否满足. 若仍有冲突或测试不通过, 继续修复 → 重新合并 → 重新测试, **直到没有冲突且测试通过为止**.
        一切结束后，尝试git push，如果因为认证，失败了也没关系，跳过即可。
      `;
    },
    en: (c, t) => {
      const wt = (c.issue && c.issue.use_worktree && c.project && c.project.bind_path)
        ? { root: c.project.bind_path, branch: c.issue.worktree_branch }
        : null;
      if (!wt) return null;
      if (!c.worktree_is_repo_root) {
        return md`
          ${t.enAlt}
          This Issue enabled git worktree, but the project bind path \`${wt.root}\` is currently not a Git repository root. The platform has ignored the git worktree option.
          Please complete the task directly in the normal working directory \`${wt.root}\`; do not create or switch git worktrees.
        `;
      }
      const wtPath = `${wt.root}/${wt.branch}`;
      return md`
        ${t.en}
        This Issue enables git worktree. Repo root: \`${wt.root}\` ; your workspace: \`${wtPath}\` (branch \`${wt.branch}\`).
        The platform only created an empty placeholder directory at that path; **you must create the actual git worktree yourself**.

        ### Step 1 (before any task action)
        In the repo root, initialize the placeholder directory as a git worktree, create and check out the branch, then enter the workspace:

        \`\`\`bash
        ${`cd "${wt.root}"`}
        ${`rm -rf "${wtPath}"   # platform placeholder empty dir; git worktree add does not accept an existing directory`}
        ${`git worktree add -b "${wt.branch}" "${wtPath}" 2>/dev/null \\`}
        ${`  || git worktree add "${wtPath}" "${wt.branch}"   # reuse the branch if it already exists`}
        ${`cd "${wtPath}"`}
        \`\`\`

        From now on, make all code changes inside this worktree. (Note: there may be more than one git repo, so adapt as needed.)

        ${c.session_is_assistant ? '### When the task is done (success or failure)' : '### When the task is done (success or failure, do this before running the command below)'}
        ${`Merge branch \`${wt.branch}\` into the \`agent_smart_dev\` branch:`}

        \`\`\`bash
        ${`cd "${wtPath}"`}
        ${`git add -A && git commit -m "task: ${wt.branch}" || true`}
        ${`cd "${wt.root}"`}
        git show-ref --verify --quiet refs/heads/agent_smart_dev || git branch agent_smart_dev
        git checkout agent_smart_dev
        ${`git merge "${wt.branch}"`}
        \`\`\`

        If the merge has conflicts, you must resolve all of them before completing the merge; after merging, re-run the tests to verify the requirements are met. If conflicts remain or tests fail, keep fixing → re-merging → re-testing, **until there are no conflicts and the tests pass**.
        When everything is done, try git push; if it fails due to authentication, that is fine, just skip it.
      `;
    },
  },
});

// tightNext: 复刻旧版 —— completionFlag 段尾不带空行, 其后的 Issue/Session 段紧跟 (段间零空行)
export const CompletionFlagSection = defineSection({
  key: 'completionFlag',
  title: { zh: '## 当任务完成时的最后一步', en: '## Final step when the task is complete' },
  tightNext: true,
  build: {
    zh: (c, t) => {
      if (!(c.session && c.session.session_id && c.session.session_id !== '(待创建)')) return null;
      if (c.session_is_assistant) return null;
      return md`
        ${t.zh}
        当任务最终成功时，运行 \`declare_job_done ${c.session.session_id}\` 删除 running.flag 文件；当任务最终失败时，运行 \`declare_job_failed ${c.session.session_id} "失败原因"\` 写入 failed.flag 并删除 running.flag。不要轻易放弃，尝试一切可能解决问题的方法，直到你确信无法继续为止。每当用户提出新问题或新指令时，都会创建新的 flag 文件。
      `;
    },
    en: (c, t) => {
      if (!(c.session && c.session.session_id && c.session.session_id !== '(待创建)')) return null;
      if (c.session_is_assistant) return null;
      return md`
        ${t.en}
        When the task ultimately succeeds, run \`declare_job_done ${c.session.session_id}\` to remove running.flag; when it ultimately fails, run \`declare_job_failed ${c.session.session_id} "failure reason"\` to write failed.flag and remove running.flag. Do not give up easily — try every possible way to solve the problem until you are convinced you cannot continue. Whenever the user provides a new question or instruction, a new flag file will be created.
      `;
    },
  },
});

export const ScheduledWakeupSection = defineSection({
  key: 'scheduledWakeup',
  title: { zh: '## Mobius 定时唤醒', en: '## Mobius scheduled wake-ups' },
  build: {
    zh: (c, t) => {
      const sessionId = c.session?.session_id;
      if (!sessionId || sessionId === '(待创建)') return null;
      return md`
        ${t.zh}
        当用户要求稍后或周期性继续工作时，使用后台定时唤醒（不要使用CronCreate等ClaudeCode工具，所有定时任务，mobius_schedule_*是唯一可以使用的工具）：
        - 单次：\`mobius_schedule_wake_me_up ${sessionId} --once --after-time 30m --reminder "检查构建结果"\`
        - 周期：\`mobius_schedule_wake_me_up ${sessionId} --interval --interval-time 1h --reminder "检查服务状态"\`
        - 查看：\`mobius_schedule_list\`
        - 取消本 Session 全部定时唤醒：\`mobius_schedule_cancel_all --session-id ${sessionId}\`
        时长支持 30s、10m、2h、1d 格式；\`--once\` 与 \`--interval\` 必须二选一，interval 最短 10m。\`--reminder\` 要写唤醒后应执行的具体工作。
      `;
    },
    en: (c, t) => {
      const sessionId = c.session?.session_id;
      if (!sessionId || sessionId === '(pending)' || sessionId === '(待创建)') return null;
      return md`
        ${t.en}
        When the user asks to continue work later or periodically, use the backend scheduler instead of sleeping or polling:
        - Once: \`mobius_schedule_wake_me_up ${sessionId} --once --after-time 30m --reminder "check the build result"\`
        - Interval: \`mobius_schedule_wake_me_up ${sessionId} --interval --interval-time 1h --reminder "check service health"\`
        - List: \`mobius_schedule_list\`
        - Cancel every wake-up for this Session: \`mobius_schedule_cancel_all --session-id ${sessionId}\`
        Durations use forms such as 30s, 10m, 2h, and 1d. Exactly one of \`--once\` or \`--interval\` is required; intervals are at least 10m. The \`--reminder\` is the concrete work to perform after wake-up.
      `;
    },
  },
});

export const IssueSection = defineSection({
  key: 'issue',
  title: { zh: '## Issue', en: '## Issue' },
  build: {
    zh: (c, t) => !c.issue ? null : md`
      ${t.zh}
      - 标题: ${c.issue.title}
      - 状态: ${ISSUE_STATUS_LABELS[c.issue.status] || c.issue.status || '未知'}
      ${c.issue.description ? `- 描述:\n${indent(c.issue.description)}` : ''}
    `,
    en: (c, t) => !c.issue ? null : md`
      ${t.en}
      - Title: ${c.issue.title}
      - Status: ${ISSUE_STATUS_LABELS_EN[c.issue.status] || c.issue.status || 'Unknown'}
      ${c.issue.description ? `- Description:\n${indent(c.issue.description)}` : ''}
    `,
  },
});

export const SessionSection = defineSection({
  key: 'session',
  title: { zh: '## Session', en: '## Session' },
  build: {
    zh: (c, t) => !c.session ? null : md`
      ${t.zh}
      - 名称: ${c.session.name}
      - 状态: ${SESSION_STATUS_LABELS[c.session.status] || c.session.status || '未知'}
      ${c.session.research_role ? `- 角色: ${c.session.research_role}` : ''}
      ${c.session.description ? `- 描述:\n${indent(c.session.description)}` : ''}
    `,
    en: (c, t) => !c.session ? null : md`
      ${t.en}
      - Name: ${c.session.name}
      - Status: ${SESSION_STATUS_LABELS_EN[c.session.status] || c.session.status || 'Unknown'}
      ${c.session.research_role ? `- Research Role: ${c.session.research_role}` : ''}
      ${c.session.description ? `- Description:\n${indent(c.session.description)}` : ''}
    `,
  },
});

// doubleGap: 复刻旧版 —— pcTaskMode 段以 '\n## ' 开头, 与前段之间形成双空行
export const PcTaskModeSection = defineSection({
  key: 'pcTaskMode',
  title: { zh: '## PC/Terminal 任务模式', en: '## PC/Terminal Task Mode' },
  doubleGap: true,
  build: {
    zh: (c, t) => {
      const prompt = c.pc_task_mode_prompt_zh;
      return prompt ? md`
        ${t.zh}

        ${prompt}
      ` : null;
    },
    en: (c, t) => {
      const prompt = c.pc_task_mode_prompt_en;
      return prompt ? md`
        ${t.en}

        ${prompt}
      ` : null;
    },
  },
});

// 拼装顺序 (同时是前端有序锚点扫描的边界顺序)。question 不在此列 —— 它由 wrapUserMessage
// 在 body 之后追加, 前端扫描时作为最后一个锚点单独消费。
export const SESSION_SECTIONS: SectionDef[] = [
  TransferSection,
  HeaderSection,
  UserSection,
  ProjectSection,
  ResearchSection,
  BlackboardSection,
  PeersSection,
  MemorySection,
  SkillsSection,
  WorktreeSection,
  ScheduledWakeupSection,
  CompletionFlagSection,
  IssueSection,
  SessionSection,
  PcTaskModeSection,
];

// wrapUserMessage 追加的用户问题标题 (双语文案唯一事实源, rounds.ts 的包装判定也引用它)
export const QuestionTitle = { zh: '## 用户的问题', en: "## User's Question" } as const;

export function questionPattern(lang: 'zh' | 'en'): RegExp {
  return new RegExp(`^${escapeRegExp(QuestionTitle[lang])}$`, 'm');
}

// ── 系统提示词标记注入 ────────────────────────────────────────────────────
// 这些 key 的 section 拼装时各自包一对 <mobius_system_prompt> 标记 (仍留在首条用户消息里),
// claude-code 驱动层 (session-lifecycle queueSession) 检到标记后把块内文本经
// --append-system-prompt 注入真正的系统提示词, 再粘贴去掉标记块的剩余正文。
// Memory / Skill 的全部条目随所在段整体进标记, 不做条目级长度分流。
// 未列出的 section (research / blackboard / peers / worktree / pcTaskMode) 不打标记。
// Each listed section carries its own <mobius_system_prompt> marker pair at
// prompt-build time; the claude-code driver lifts the marked text into the
// real system prompt. Every memory / skill entry follows its section wholesale.
export const SYSTEM_PROMPT_SECTION_KEYS: ReadonlySet<string> = new Set([
  'transfer',
  'header',
  'user',
  'project',
  'memory',
  'skills',
  'scheduledWakeup',
  'completionFlag',
  'issue',
  'session',
]);

// 标记开闭字符串唯一事实源 (驱动层的提取正则也从这里派生)
// Single source of the marker strings; the driver derives its regex from them
export const MOBIUS_SYSTEM_PROMPT_OPEN = '<mobius_system_prompt>';
export const MOBIUS_SYSTEM_PROMPT_CLOSE = '</mobius_system_prompt>';

// 隐藏标记行但保留块内内容: 用于不消费标记的后端 (codex / deepseek-harness 等,
// 消息文本等价于历史未打标格式) 以及落库/展示场景。claude-code 驱动层不走这里,
// 它用整块提取 (块内文本进系统提示词, 剩余正文不含标记)。
// Hide the marker lines but keep the inner content: for backends that do not
// consume the marker and for stored/displayed prompt records. The claude-code
// driver instead lifts whole blocks (inner text to the system prompt, marker
// gone from the pasted remainder).
export function stripMobiusSystemPromptMarkers(text: string): string {
  return String(text || '')
    .replace(new RegExp(`${MOBIUS_SYSTEM_PROMPT_OPEN}\\n?`, 'g'), '')
    .replace(new RegExp(`\\n?${MOBIUS_SYSTEM_PROMPT_CLOSE}`, 'g'), '');
}
