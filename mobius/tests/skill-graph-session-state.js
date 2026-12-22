/**
 * skill-graph-session-state.js — 校验 GET /api/skills/graph?session_id=... 的会话启用态:
 *   走真实 HTTP 路由, 建 user/project/issue/session, 确认:
 *     - 不带 session_id → session_state = 'unknown'
 *     - 带 session_id → 会话注入的技能标 enabled, 其余标 disabled
 *     - 不存在的 session_id → 不报错, 仍返回图谱 (unknown)
 */
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mobius-graph-session-'))
process.env.CORE_DATA_PATH = tempRoot
// DB 也隔离: 共享 DB 会与真实数据/其它测试撞主键
process.env.DB_PATH = path.join(tempRoot, 'test-mobius.db')
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-skill-graph'

function cleanup() {
  try { fs.rmSync(tempRoot, { recursive: true, force: true }) } catch {}
}
process.on('exit', cleanup)

const jwt = require('jsonwebtoken')
const express = require('express')
const { JWT_SECRET } = require('../backend/config')
const { Users } = require('../backend/repositories/users')
const { Projects } = require('../backend/repositories/projects')
const { Issues } = require('../backend/repositories/issues')
const { Sessions } = require('../backend/repositories/sessions')
const skillsFs = require('../backend/services/skills-fs')
const skillsRouter = require('../backend/routes/skills.ts').router

// ── 造数据 ──
const userId = 'graph-session-user'
Users.createOrRestore({
  id: userId, display_name: 'Graph Session',
  password_hash: 'x', role: 'user', work_dir: path.join(tempRoot, 'work'),
})
Projects.insert({ id: 'graph-proj', name: 'Graph Project', description: '', createdBy: userId })
Issues.insert({ id: 'graph-issue', project_id: 'graph-proj', title: 'Graph Issue', description: '', created_by: userId })

// 用户级技能: 会话注入清单里含它
const skillDir = path.join(skillsFs.ROOT, `user=${userId}`, 'default_project', '.claude', 'skills', 'inject-me')
fs.mkdirSync(skillDir, { recursive: true })
fs.writeFileSync(
  path.join(skillDir, 'SKILL.md'),
  '---\nname: inject-me\ndescription: 会被本次会话注入的技能\n---\n\nBody here.\n',
)
const injectId = `user:${userId}:inject-me`

// 第二个用户级技能: 不在会话注入清单里 → 应标 disabled
const otherDir = path.join(skillsFs.ROOT, `user=${userId}`, 'default_project', '.claude', 'skills', 'not-injected')
fs.mkdirSync(otherDir, { recursive: true })
fs.writeFileSync(
  path.join(otherDir, 'SKILL.md'),
  '---\nname: not-injected\ndescription: 本次会话不会注入的技能\n---\n\nOther body.\n',
)
const otherId = `user:${userId}:not-injected`

Sessions.insert({
  session_id: 'graph-session-1',
  issue_id: 'graph-issue',
  project_id: 'graph-proj',
  scope_type: 'issue',
  user_id: userId,
  name: 'Graph Session',
  description: '',
  session_key: 'graph-session-1',
  excluded_skill_ids: [],
  excluded_memory_ids: [],
  selection_snapshot: { skills: [{ id: injectId, name: 'inject-me' }], memories: [], totals: { skills: 1, memories: 0 } },
})

const token = jwt.sign({ id: userId }, JWT_SECRET, { expiresIn: '1h' })

// ── 起服务 ──
const app = express()
app.use(express.json())
app.use('/api/skills', skillsRouter)
const server = app.listen(0)
const base = () => `http://127.0.0.1:${server.address().port}/api/skills/graph`
const authHeader = { Authorization: `Bearer ${token}` }

server.on('listening', async () => {
  try {
    // ── 1. 不带 session_id → unknown ──
    const plain = await (await fetch(base(), { headers: authHeader })).json()
    const plainSkill = plain.nodes.find(n => n.id === injectId)
    assert.ok(plainSkill, '注入技能应在图里')
    assert.strictEqual(plainSkill.session_state, 'unknown', '不带 session_id 时应为 unknown')

    // ── 2. 带 session_id → enabled / disabled ──
    const scoped = await (await fetch(`${base()}?session_id=graph-session-1`, { headers: authHeader })).json()
    const scopedSkill = scoped.nodes.find(n => n.id === injectId)
    assert.ok(scopedSkill, '注入技能应在图里')
    assert.strictEqual(scopedSkill.session_enabled, true, '会话注入的技能应标 enabled')
    assert.strictEqual(scopedSkill.session_state, 'enabled')
    assert.strictEqual(scopedSkill.description, '会被本次会话注入的技能', '作用描述应透出')
    assert.ok(scopedSkill.body_size > 0, 'body_size 应透出')

    // 未注入的其它技能标 disabled
    // 未注入的用户级技能 → disabled
    const otherSkill = scoped.nodes.find(n => n.id === otherId)
    assert.ok(otherSkill, '未注入技能应在图里')
    assert.strictEqual(otherSkill.session_state, 'disabled', '未注入的技能应标 disabled')
    assert.strictEqual(otherSkill.session_enabled, false)
    // 普通 Issue 会话不强制注入内置技能 → 标 disabled (与会话面板一致)
    const builtin = scoped.nodes.find(n => n.id === 'builtin:mobius-planner')
    if (builtin) assert.strictEqual(builtin.session_state, 'disabled', '普通会话的内置技能应标 disabled')

    // ── 2b. 每个 skill 节点都必须带 session_state (前端据此决定按钮可用) ──
    // 回归锁: 后端若没读 session_id, 节点会缺 session_state → 前端
    // hasSessionScope 恒为 false → 「本次会话」按钮永远点不动, 且无任何报错。
    for (const node of scoped.nodes) {
      if (node.kind !== 'skill') continue
      assert.ok(
        node.session_state === 'enabled' || node.session_state === 'disabled',
        `skill 节点 ${node.id} 应带 session_state, 实际 ${node.session_state}`,
      )
      assert.strictEqual(typeof node.session_enabled, 'boolean')
    }

    // ── 3. 不存在的 session_id → 不报错, 仍出图 ──
    const missing = await (await fetch(`${base()}?session_id=does-not-exist`, { headers: authHeader })).json()
    assert.ok(missing && Array.isArray(missing.nodes), '不存在的会话仍应返回图谱')
    const missingSkill = missing.nodes.find(n => n.id === injectId)
    assert.strictEqual(missingSkill.session_state, 'unknown', '不存在的会话应退回 unknown')

    console.log('skill-graph-session-state: ok')
  } catch (e) {
    console.error('FAIL:', e.message)
    process.exitCode = 1
  } finally {
    server.close()
  }
})
