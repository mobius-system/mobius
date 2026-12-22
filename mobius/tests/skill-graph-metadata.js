/**
 * skill-graph-metadata.js — 技能图谱的 G4 增强校验:
 *   1. skill 节点带 description / research_role / body_size (图谱上直接看得到"作用")。
 *   2. 传 sessionSkillIds 时节点带 session_enabled / session_state (当前会话是否启用)。
 *   3. 不传 sessionSkillIds 时 session_state = 'unknown' (与会话无关, 不误标)。
 */
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mobius-skill-graph-'))
process.env.CORE_DATA_PATH = tempRoot
process.env.DB_PATH = path.join(tempRoot, 'mobius.db')

const skillsFs = require('../backend/services/skills-fs')
const { buildSkillGraph } = require('../backend/services/skill-graph')

function cleanup() {
  try { fs.rmSync(tempRoot, { recursive: true, force: true }) } catch {}
}
process.on('exit', cleanup)

// 造一个用户级技能: 带 description + research_role + 正文
const userId = 'graph-user'
const skillDir = path.join(skillsFs.ROOT, `user=${userId}`, 'default_project', '.claude', 'skills', 'alpha-skill')
fs.mkdirSync(skillDir, { recursive: true })
fs.writeFileSync(
  path.join(skillDir, 'SKILL.md'),
  '---\nname: alpha-skill\ndescription: 把想法变成可执行计划\nresearch_role: planner\n---\n\n# Alpha\n\nStep 1. Plan.\n',
)

const user = { id: 'graph-account-id', username: userId, role: 'user' }
const graph = buildSkillGraph(user)

// ── 1. 元数据落到节点上 ──
const alpha = graph.nodes.find(n => n.id === `user:${userId}:alpha-skill`)
assert.ok(alpha, 'alpha 技能节点应存在')
assert.strictEqual(alpha.kind, 'skill')
assert.strictEqual(alpha.description, '把想法变成可执行计划')
assert.strictEqual(alpha.research_role, 'planner')
assert.ok(alpha.body_size > 0, 'body_size 应为正数')

// scope 节点指向该技能 (contains 边)
const scopeNode = graph.nodes.find(n => n.id === 'scope:user')
assert.ok(scopeNode, '用户 scope 节点应存在')
assert.ok(
  graph.edges.some(e => e.from === 'scope:user' && e.to === alpha.id && e.kind === 'contains'),
  'scope → skill 的 contains 边应存在',
)

// ── 2. 传入会话清单 → 标注启用态 ──
const enabledGraph = buildSkillGraph(user, { sessionSkillIds: [alpha.id] })
const enabledAlpha = enabledGraph.nodes.find(n => n.id === alpha.id)
assert.strictEqual(enabledAlpha.session_enabled, true, '清单内的技能应标 enabled')
assert.strictEqual(enabledAlpha.session_state, 'enabled')

// 清单外的技能标 disabled (会话可见但未注入)
const builtin = enabledGraph.nodes.find(n => n.kind === 'skill' && n.id !== alpha.id)
if (builtin) {
  assert.strictEqual(builtin.session_enabled, false)
  assert.strictEqual(builtin.session_state, 'disabled')
}

// ── 3. 不传清单 → unknown, 不误标 ──
assert.strictEqual(alpha.session_state, 'unknown')
assert.strictEqual(alpha.session_enabled, undefined)

console.log('skill-graph-metadata: ok')
