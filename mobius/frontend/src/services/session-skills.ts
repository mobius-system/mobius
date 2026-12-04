/**
 * 会话 Skill / Memory 的共享数据层.
 *
 * Quick Palette (skill-quick-palette.tsx) 与完整面板 (session-welcome.tsx 的
 * SessionSkillMemoryEditor) 都通过这里取数与注入, 保证两处的口径一致:
 *   - 数据源: GET /api/sessions/:id/selection-snapshot (含 all_* 全量目录 + enabled 标记)
 *   - 注入:   POST /api/sessions/:id/emphasize  (kind + id)
 */
import { api } from '../store'

export type SessionScope = 'user' | 'project' | 'builtin' | 'issue'

export type SessionSkillItem = {
  id: string
  name: string
  description?: string
  scope?: SessionScope | string
  enabled: boolean
  /** 技能市场来源/套件信息 (供套件徽标渲染) */
  market?: any
}

export type SessionSkillBundle = {
  skills: SessionSkillItem[]
  memories: SessionSkillItem[]
  totals: { skills: number; memories: number }
}

export const SCOPE_LABEL: Record<string, string> = {
  user: '用户级',
  project: '项目级',
  builtin: '内置',
  issue: '任务级',
}

type SnapshotResponse = {
  snapshot?: {
    skills?: any[]
    memories?: any[]
    all_skills?: any[]
    all_memories?: any[]
    totals?: { skills?: number; memories?: number }
  }
}

/** 拉取会话可选的 Skill / Memory 全量目录 (含"本会话已注入"标记)。 */
export async function fetchSessionSkills(sessionId: string): Promise<SessionSkillBundle> {
  const res = await api(`/api/sessions/${sessionId}/selection-snapshot`) as SnapshotResponse
  const snap = res?.snapshot || {}
  const map = (list: any[] | undefined) => (list || []).map(item => ({
    id: String(item?.id || ''),
    name: String(item?.name || ''),
    description: item?.description ? String(item.description) : undefined,
    scope: item?.scope ? String(item.scope) : undefined,
    enabled: item?.enabled !== false,
    market: item?.market ?? null,
  })).filter(item => item.id && item.name)
  const skills = map(snap.all_skills && snap.all_skills.length > 0 ? snap.all_skills : snap.skills)
  const memories = map(snap.all_memories && snap.all_memories.length > 0 ? snap.all_memories : snap.memories)
  return {
    skills,
    memories,
    totals: {
      skills: Number(snap.totals?.skills ?? skills.length),
      memories: Number(snap.totals?.memories ?? memories.length),
    },
  }
}

/**
 * 注入 (追加) 或强调一个条目到当前会话上下文。
 * 两者走同一个端点: 已注入的再调一次就是"强调"。
 */
export async function injectSessionItem(
  sessionId: string,
  kind: 'skill' | 'memory',
  itemId: string,
): Promise<void> {
  await api(`/api/sessions/${sessionId}/emphasize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind, id: itemId }),
  })
}

/** 读取某个条目在本会话快照中的正文 (用于"查看")。 */
export async function fetchSessionItemBody(
  sessionId: string,
  kind: 'skill' | 'memory',
  itemId: string,
): Promise<string> {
  const res = await api(`/api/sessions/${sessionId}/context-item?kind=${kind}&item_id=${encodeURIComponent(itemId)}`) as any
  const body = typeof res?.body === 'string' ? res.body : ''
  return body || '（这个条目没有正文内容）'
}
