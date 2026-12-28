const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

// 项目知识去重回归: 用户身份迁到 uuid 后, syncProjectKnowledge 拿 projects.created_by(uuid) 直接拼
// memory 路径, 把 project-knowledge.md 写到了 user=<uuid>/ 新目录, 而旧目录 user=<username>/ 那份
// 仍被 listForProject 枚举到 → 会话面板里「<项目名>的项目知识」显示两遍.
// 这里覆盖: ① 路径用户段回到 username, 带 uuid 目录副本时列表只剩一条 ② uuid 目录的旧 id 能解析到现存那条
// ③ 老会话 selection snapshot 里记的 uuid id 重建后仍是「已注入」, 且只有一条.
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mobius-project-knowledge-dedupe-'))
process.env.DB_PATH = path.join(tempRoot, 'mobius.db')
process.env.MOBIUS_DATA_PATH = tempRoot
process.env.CORE_DATA_PATH = tempRoot
process.env.MODEL_ACCESS_PATH = path.join(tempRoot, 'model-access.json')
process.env.WORKSPACE_ROOT = path.join(tempRoot, 'workspace')
process.env.ENABLE_PASSWORD_LOGIN = 'false'

const bcrypt = require('bcryptjs')
const { db } = require('../db')
const { Projects } = require('../backend/repositories/projects')
const { Issues } = require('../backend/repositories/issues')
const { Sessions } = require('../backend/repositories/sessions')
const { Memories } = require('../backend/repositories/memories')
const { syncProjectKnowledge } = require('../backend/services/project-knowledge')
const memoriesFs = require('../backend/services/memories-fs')
const { buildLiveSessionSelectionSnapshot, markSessionSelectionEnabled } = require('../backend/services/session-context')

function cleanup() {
  try { fs.rmSync(tempRoot, { recursive: true, force: true }) } catch {}
}
process.on('exit', cleanup)

const userId = '11111111-1111-4111-8111-111111111111'
const username = 'fuqingxu'
db.prepare(
  `INSERT INTO users (id, username, display_name, password_hash, role, work_dir, group_id)
   VALUES (?, ?, ?, ?, ?, ?, 'default')`,
).run(userId, username, '付清旭', bcrypt.hashSync('pw', 10), 'admin', path.join(tempRoot, 'workspace', userId))

const bindPath = path.join(tempRoot, 'proj')
fs.mkdirSync(path.join(bindPath, '.imac'), { recursive: true })
fs.writeFileSync(path.join(bindPath, '.imac', 'project_knowledge.md'), '# 项目知识\n\n正文\n', 'utf8')
Projects.insert({ id: 'p1', name: '专业视频制作', createdBy: userId, bindPath })
assert.strictEqual(Projects.findById('p1').created_by, userId, 'fixture: created_by is a uuid')

const staleId = `project:${userId}:p1:project-knowledge`
const liveId = `project:${username}:p1:project-knowledge`
const memoryPath = (uid) => path.join(tempRoot, 'memories', `user=${uid}`, 'project=p1', 'project-knowledge.md')

// 迁移后的错误状态: 同步曾把副本写到 user=<uuid>/ 目录 (旧 id), 正文是旧快照.
const staleUpsert = memoriesFs.upsertProjectMemory({
  userId, projectId: 'p1', slug: 'project-knowledge',
  name: '专业视频制作的项目知识', description: '自动同步自 uuid 目录', body: '# 项目知识\n\n旧正文\n',
})
assert.ok(staleUpsert.ok, 'stale copy seeded')
assert.ok(fs.existsSync(memoryPath(userId)), 'stale copy on disk')

// ① 同步: 路径用户段回到 username, uuid 目录副本被收口, 结果里报告删了几份.
const sync = syncProjectKnowledge(Projects.findById('p1'))
assert.ok(sync.ok && sync.synced, 'sync succeeded')
assert.strictEqual(sync.memory.id, liveId, 'canonical memory lives under the username directory')
assert.strictEqual(sync.removed_duplicates, 1, 'the uuid-directory copy was removed')
assert.ok(!fs.existsSync(memoryPath(userId)), 'stale copy removed')
assert.ok(fs.existsSync(memoryPath(username)), 'canonical copy kept')

// 面板 / 注入都走 Memories.listForProject (先同步再列): 必须恰好一条, 且是 username 目录那份.
const listed = Memories.listForProject('p1')
assert.strictEqual(listed.length, 1, 'project knowledge must be listed exactly once')
assert.strictEqual(listed[0].id, liveId)
assert.strictEqual(listed[0].name, '专业视频制作的项目知识')
assert.ok(listed[0].body.includes('正文') && !listed[0].body.includes('旧正文'), 'body comes from the source file')
// 再列一次仍然一条 (幂等), 原始 FS 列表也只剩一个文件.
assert.strictEqual(Memories.listForProject('p1').length, 1)
assert.strictEqual(memoriesFs.listForProject('p1').length, 1)
console.log('PASS project knowledge listed once after owner directory migration')

// ② uuid 目录的旧 id 解析到现存那条; 现存 id 与无关 id 不受影响.
const sibling = memoriesFs.findProjectMemorySibling(staleId)
assert.ok(sibling && sibling.id === liveId, 'stale id resolves to the live sibling')
assert.strictEqual(memoriesFs.findProjectMemorySibling(liveId), null, 'live id has no other sibling')
assert.strictEqual(memoriesFs.findProjectMemorySibling('user:someone:mem-x'), null, 'user scope has no sibling')
assert.strictEqual(memoriesFs.findProjectMemorySibling(`project:${username}:p1:mem-missing`), null, 'missing slug has no sibling')
console.log('PASS stale id resolves to live sibling')

// ③ 老会话 snapshot 记的是 uuid id: 重建后项目知识仍是 enabled, 且只出现一条.
Issues.insert({ id: 'i1', project_id: 'p1', title: '综合11月', description: '', created_by: userId })
Sessions.insert({
  session_id: 's1', issue_id: 'i1', project_id: 'p1', scope_type: 'issue', user_id: userId,
  name: '老会话', session_key: 'k1',
  selection_snapshot: {
    version: 1,
    skills: [],
    memories: [{ id: staleId, scope: 'project', name: '专业视频制作的项目知识', description: '', body: '' }],
    all_skills: [],
    all_memories: [{ id: staleId, scope: 'project', name: '专业视频制作的项目知识', description: '', body: '', enabled: true }],
    totals: { skills: 0, memories: 1 },
    excluded_skill_ids: [], excluded_memory_ids: [],
  },
})
const user = { id: userId, username, display_name: '付清旭', role: 'admin' }
const session = Sessions.findById('s1')
const snapshot = buildLiveSessionSelectionSnapshot(user, session)
assert.ok(snapshot, 'live snapshot built')
const knowledgeRows = snapshot.all_memories.filter((m) => m.name === '专业视频制作的项目知识')
assert.strictEqual(knowledgeRows.length, 1, 'exactly one project knowledge row in all_memories')
assert.strictEqual(knowledgeRows[0].id, liveId, 'row carries the live id')
assert.strictEqual(knowledgeRows[0].enabled, true, 'stale id still counts as used')
assert.deepStrictEqual(snapshot.memories.map((m) => m.id), [liveId], 'injected list holds the live id')
console.log('PASS stale selection snapshot keeps project knowledge enabled')

// ④ markSessionSelectionEnabled 收到 uuid id 也能把现行条目标成 enabled.
Sessions.insert({
  session_id: 's2', issue_id: 'i1', project_id: 'p1', scope_type: 'issue', user_id: userId,
  name: '新会话', session_key: 'k2',
  selection_snapshot: {
    version: 1, skills: [], memories: [],
    all_skills: [], all_memories: [{ id: liveId, scope: 'project', name: '专业视频制作的项目知识', description: '', body: '', enabled: false }],
    totals: { skills: 0, memories: 1 }, excluded_skill_ids: [], excluded_memory_ids: [],
  },
})
assert.strictEqual(markSessionSelectionEnabled(user, Sessions.findById('s2'), 'memory', [staleId]), true, 'stale id marks the live row')
const refreshed = buildLiveSessionSelectionSnapshot(user, Sessions.findById('s2'))
assert.strictEqual(refreshed.all_memories.filter((m) => m.id === liveId)[0].enabled, true)
console.log('PASS stale id marks the live row enabled')

// ⑤ created_by 本身已是 username (未迁移的库) 或查不到用户时沿用原值, 不乱换目录; 为空才回落调用方.
//    (projects.created_by 有外键, 库里插不进无主项目, 这里直接喂 project 对象.)
const unmigrated = syncProjectKnowledge({ id: 'p3', created_by: 'someone-else', bind_path: bindPath }, {})
assert.ok(unmigrated.ok && unmigrated.synced, 'unmigrated owner sync succeeded')
assert.strictEqual(unmigrated.memory.id, 'project:someone-else:p3:project-knowledge')
const orphan = syncProjectKnowledge({ id: 'p4', created_by: '', bind_path: bindPath }, { fallbackUserId: 'caller' })
assert.ok(orphan.ok && orphan.synced, 'fallback owner sync succeeded')
assert.strictEqual(orphan.memory.id, 'project:caller:p4:project-knowledge')
console.log('PASS owner resolution keeps unmigrated / unknown owners and only falls back when empty')
