const assert = require('assert')
const Database = require('better-sqlite3')
const { initializeSearchIndex, indexBatch, queryIndex } = require('../backend/services/search/index')
const { parseSearchQuery, extractSearchContent, matchingSnippet, searchWords } = require('../backend/services/search/content')

const db = new Database(':memory:')
db.exec(`CREATE TABLE entries(session_id TEXT,uuid TEXT,seq INTEGER,ts INTEGER,json TEXT,round_opener INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE ingest_state(session_id TEXT PRIMARY KEY,error TEXT);`)
initializeSearchIndex(db)
const allowed = new Set(['inside', 'old-session'])
assert.strictEqual(extractSearchContent({ message: { content: [
  { type: 'input_image', image_url: 'data:image/png;base64,SECRETIMAGE' },
  { type: 'text', text: '图片说明文字' }
] } }).text, '图片说明文字')
assert.ok(!extractSearchContent({ payload: { type: 'function_call_output', output: '截图 data:image/png;base64,QUJDRA== 完成' } }).text.includes('QUJDRA'))
function add(session, uuid, text, opener = 0) {
  db.prepare('INSERT INTO entries VALUES(?,?,?,?,?,?)').run(session, uuid, 1, Date.now(),
    JSON.stringify({ type: 'user', message: { role: 'user', content: text } }), opener)
}
function search(query, options = {}) {
  return queryIndex(db, { query, sessionIds: [...allowed], limit: 50, maxFragments: 3, ...options })
}
function drain() { while (indexBatch(db, allowed, 2)) {} }

add('inside', 'both', '数据库连接失败，需要修复。API 调用报错，repair.md 记录解决办法。')
add('inside', 'only-one', '数据库读取成功')
add('outside', 'external', '数据库连接失败，需要修复，API 调用报错。')
add('old-session', 'old', '数据库连接失败，需要修复')
assert.strictEqual(search('数据库 修复').indexing, true)
drain()
db.prepare('INSERT INTO history_search_pending SELECT rowid FROM entries WHERE uuid=?').run('both')
const repeated = {}
indexBatch(db, allowed, 10, repeated)
assert.strictEqual(repeated.skipped, 1)
assert.strictEqual(repeated.processed, 0)
assert.strictEqual(search('数据库 修复').hits.length, 2)
assert.deepStrictEqual(search('API 报错').hits[0].fragments.map(item => item.uuid), ['both'])
assert.strictEqual(search('不存在的关键词').hits.length, 0)
assert.strictEqual(search('api 报错', { caseSensitive: true }).hits.length, 0)
assert.strictEqual(search('API 报错', { caseSensitive: true }).hits.length, 1)
assert.strictEqual(search('repair.md').hits.length, 1)
assert.strictEqual(search('API 报错', { sessionIds: ['old-session'] }).hits.length, 0)
assert.strictEqual(search('数据库 修复', { sessionIds: [] }).hits.length, 0)
assert.strictEqual(search('数据库 修复').indexing, false)
assert.throws(() => parseSearchQuery('a'), /2～200/)
assert.throws(() => parseSearchQuery('" *'), /有效/)
assert.ok(parseSearchQuery('API OR repair').match.includes('AND'))
assert.strictEqual(extractSearchContent({ message: { role: 'user', content:
  '以下信息描述了你正在协助的用户\nsecret-injected\n## 用户的问题\n实际问题 API 报错' } }).text.includes('secret-injected'), false)
assert.ok(extractSearchContent({ type: 'response_item', payload: { role: 'assistant', content: [{ type: 'output_text', text: '中文回答' }] } }).text.includes('中文回答'))
assert.ok(extractSearchContent({ payload: { type: 'function_call_output', output: '工具结果' } }).text.includes('工具结果'))
const longText = '头部关键词' + 'a'.repeat(220000) + ' 尾部关键词'
assert.ok(matchingSnippet(longText, ['头部关键词', '尾部关键词'], {}).includes('尾部关键词'))
const largeText = '数据库修复 API repair.md\n'.repeat(260000) + '最终关键词'
const tokenizationStarted = Date.now()
assert.deepStrictEqual(new Set(searchWords(largeText)), new Set(searchWords('数据库修复 API repair.md\n最终关键词')))
assert.ok(Date.now() - tokenizationStarted < 15000, 'multi-megabyte messages must not stall indexing')
assert.ok(searchWords(' '.repeat(4090) + 'boundarykeyword').includes('boundarykeyword'))
db.prepare('UPDATE entries SET json=? WHERE uuid=?').run(JSON.stringify({ message: { content: '已经恢复正常' } }), 'both')
drain()
assert.strictEqual(search('API 报错').hits.length, 0)
db.prepare('DELETE FROM entries WHERE session_id=?').run('old-session')
assert.strictEqual(search('数据库 修复').hits.length, 0)
add('inside', 'new', '新增中文内容，修复连接问题')
drain()
assert.strictEqual(search('修复 连接').hits[0].fragments[0].uuid, 'new')
// 「仅用户输入」(userOnly): 只有每组开头的消息 (round_opener=1) 算命中, 同词出现在回复里不算.
// "User only" (userOnly): only a group's opening message (round_opener=1) may match; the same
// words inside a reply do not.
add('inside', 'opener-hit', '用户提问 含有 连接 关键词', 1)
add('inside', 'reply-hit', '助手回复 含有 连接 关键词', 0)
drain()
assert.deepStrictEqual(search('连接 关键词').hits[0].fragments.map(item => item.uuid).sort(), ['opener-hit', 'reply-hit'])
assert.deepStrictEqual(search('连接 关键词', { userOnly: true }).hits[0].fragments.map(item => item.uuid), ['opener-hit'])
const sql = db.prepare("SELECT sql FROM sqlite_master WHERE name='history_search_fts'").get().sql
assert.ok(sql.includes("content=''"), 'index must not store another copy of message text')
// 「尚未归集」只算真能归集但还没归的: 无状态行和 error 行计入, 已入库的不计;
// 原始记录已消失 (history_search_unavailable) 的会话单独计数, 撤销标记后恢复计入;
// 已入库的会话即便文件没了也仍可搜索, 不算进 vanished.
// "Not yet ingested" counts only sessions that can still be ingested: no state row or an error row
// count, an ingested one does not; sessions whose transcript is gone (history_search_unavailable)
// are tallied separately and count again once the mark is withdrawn; an already-ingested session
// stays searchable after its file disappears and is not part of the vanished figure.
db.prepare('INSERT INTO ingest_state VALUES(?,?)').run('ingested', null)
db.prepare('INSERT INTO ingest_state VALUES(?,?)').run('failed', '原生 jsonl 变小')
const coverage = options => queryIndex(db, { query: '数据库 修复', sessionIds: ['gone', 'pending', 'failed', 'ingested'],
  limit: 50, maxFragments: 3, ...options })
assert.strictEqual(coverage().unavailable_sessions, 3)
assert.strictEqual(coverage().missing_sessions, 0)
const mark = db.prepare('INSERT INTO history_search_unavailable VALUES(?,?,?)')
mark.run('gone', 'missing', new Date().toISOString())
mark.run('ingested', 'missing', new Date().toISOString())
assert.strictEqual(coverage().unavailable_sessions, 2)
assert.strictEqual(coverage().missing_sessions, 1)
db.prepare('DELETE FROM history_search_unavailable').run()
assert.strictEqual(coverage().unavailable_sessions, 3)
assert.strictEqual(coverage().missing_sessions, 0)
db.close()
console.log('indexed-search: ok')
