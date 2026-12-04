/**
 * large-session-streaming.js — regression tests for large-session streaming paths:
 *  - time-consume-waterfall streams from agent-history-store without calling backend.getHistory()
 *  - partial trailing lines in jsonl do not trigger a full waterfall rebuild
 *  - essentialDictForRound resolves opener + final via point/reverse cursor and invalidates on new entries
 *  - findLatestStoredEntry locates ai-title in reverse without materialising full history
 *  - buildTaskStateFromJsonl streams multi-chunk lines (>256 KB) without fs.readFileSync
 */
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mobius-large-stream-'))
process.env.DB_PATH = path.join(tmpDir, 'main.db')
process.env.MOBIUS_AGENT_HISTORY_STORE_PATH = path.join(tmpDir, 'history.db')
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-large-session-secret-0123456789'

const store = require('../backend/services/mobius-agent-history')
const wf = require('../backend/services/time-consume-waterfall')
const { buildTaskStateFromJsonl } = require('../backend/services/task-state-reducer')

function run() {
  const sid = 'sess-large-1'
  const jsonlPath = path.join(tmpDir, 'rollout.jsonl')
  const bigImage = Buffer.alloc(120 * 1024, 0x42).toString('base64')
  const baseMs = Date.parse('2026-12-01T10:00:00.000Z')
  const iso = (sec) => new Date(baseMs + sec * 1000).toISOString()

  // Seed one round opener via send path + Codex rollout events including a >120KB tool output & MCP image
  store.writeMobiusCoreEntry({
    sessionId: sid,
    content: 'First question',
    primaryPath: jsonlPath,
    timestamp: iso(0),
    kind: 'user_input',
  })

  const lines = [
    { timestamp: iso(1), type: 'event_msg', payload: { type: 'task_started' } },
    { timestamp: iso(3), type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'call_1', name: 'remote_view_image' } },
    {
      timestamp: iso(8),
      type: 'response_item',
      payload: {
        type: 'custom_tool_call_output',
        id: 'ctco_1',
        call_id: 'call_1',
        output: [
          { type: 'input_text', text: 'ok' },
          { type: 'input_image', image_url: `data:image/png;base64,${bigImage}` },
        ],
      },
    },
    {
      timestamp: iso(9),
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        item: {
          type: 'McpToolCall',
          result: { content: [{ type: 'text', text: JSON.stringify({ content: [{ type: 'image', data: bigImage, mimeType: 'image/png' }] }) }] },
        },
      },
    },
    { timestamp: iso(10), type: 'compacted', payload: { message: 'x'.repeat(100000) } },
    { timestamp: iso(14), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'First answer' }] } },
    { timestamp: iso(15), type: 'event_msg', payload: { type: 'task_complete' } },
    { timestamp: iso(16), type: 'ai-title', aiTitle: 'Streaming Test Title' },
  ]
  fs.writeFileSync(jsonlPath, lines.map((e) => JSON.stringify(e)).join('\n') + '\n')

  // 1. Waterfall streams via iterateStoredEntries and NEVER calls backend.getHistory()
  let getHistoryCalled = 0
  const backend = {
    _resolveJsonlPath: () => jsonlPath,
    _lookupPersistedJsonlPath: () => jsonlPath,
    _lookupArchivedJsonlPath: () => jsonlPath,
    getHistory: () => {
      getHistoryCalled += 1
      throw new Error('getHistory must not be called when history store has rows')
    },
  }
  const wf1 = wf.timeConsumeWaterfallFromBackend(backend, sid, { nowMs: baseMs + 20_000 })
  assert.strictEqual(getHistoryCalled, 0, 'waterfall must stream from store instead of getHistory')
  assert.strictEqual(wf1.line_count, lines.length + 1)
  assert.ok(wf1.segments.some((s) => s.kind === 'tool' && s.duration_ms === 5000), 'tool segment extracted from >64KB custom_tool_call_output')
  assert.ok(wf1.segments.some((s) => s.kind === 'model'), 'model segments extracted')

  // 2. Partial trailing line appended to jsonl must NOT trigger full rebuild or lose data
  const partialLine = JSON.stringify({ timestamp: iso(25), type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'call_2', name: 'bash' } })
  fs.appendFileSync(jsonlPath, partialLine.slice(0, 40))
  const wfPartial = wf.timeConsumeWaterfallFromBackend(backend, sid, { nowMs: baseMs + 26_000 })
  assert.strictEqual(getHistoryCalled, 0)
  assert.strictEqual(wfPartial.line_count, wf1.line_count, 'partial line must not advance line_count')

  // Finish the partial line + add matching tool_end and confirm incremental append catches both
  fs.appendFileSync(
    jsonlPath,
    partialLine.slice(40) + '\n' + JSON.stringify({
      timestamp: iso(30),
      type: 'response_item',
      payload: { type: 'custom_tool_call_output', call_id: 'call_2', output: 'done' },
    }) + '\n',
  )
  const wfAppended = wf.timeConsumeWaterfallFromBackend(backend, sid, { nowMs: baseMs + 31_000 })
  assert.strictEqual(getHistoryCalled, 0)
  assert.strictEqual(wfAppended.line_count, wf1.line_count + 2)
  assert.ok(wfAppended.segments.some((s) => s.kind === 'tool' && s.tool_name === 'bash' && s.duration_ms === 5000))

  // 3. essentialDictForRound resolves opener + final via cursor & updates when a newer final arrives
  store.syncSession(sid, jsonlPath)
  const groups1 = store.getGroups(sid, true)
  assert.strictEqual(groups1.groups.length, 1)
  assert.strictEqual(groups1.groups[0].essential_dict.opener.message.content, 'First question')
  assert.strictEqual(groups1.groups[0].essential_dict.final.payload.content[0].text, 'First answer')

  fs.appendFileSync(jsonlPath, JSON.stringify({
    timestamp: iso(35),
    type: 'response_item',
    payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Updated answer' }] },
  }) + '\n')
  store.syncSession(sid, jsonlPath)
  const groups2 = store.getGroups(sid, true)
  assert.strictEqual(groups2.groups[0].essential_dict.final.payload.content[0].text, 'Updated answer')

  // 4. getGroupEntries projects both Codex input_image and MCP item_completed image to URLs
  const ge = store.getGroupEntries(sid, 1)
  assert.strictEqual(JSON.stringify(ge).includes(bigImage), false, 'raw base64 must be stripped from group entries')

  // 5. findLatestStoredEntry locates ai-title in reverse without loading full history
  const titleHit = store.findLatestStoredEntry(
    sid,
    jsonlPath,
    (entry) => (entry?.type === 'ai-title' ? entry.aiTitle : null),
    { rawFilter: (raw) => raw.includes('ai-title') },
  )
  assert.strictEqual(titleHit.found, true)
  assert.strictEqual(titleHit.value, 'Streaming Test Title')

  // 6. buildTaskStateFromJsonl handles multi-chunk lines (>256 KB) cleanly
  const taskFile = path.join(tmpDir, 'tasks.jsonl')
  const filler = 'z'.repeat(300 * 1024)
  fs.writeFileSync(taskFile, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: filler } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu1', name: 'TaskCreate', input: { subject: 'Cross-chunk task' } }] } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu2', name: 'TaskUpdate', input: { taskId: '1', status: 'completed' } }] } }),
  ].join('\n') + '\n')
  const taskMap = buildTaskStateFromJsonl(taskFile)
  assert.strictEqual(taskMap.get('1')?.subject, 'Cross-chunk task')
  assert.strictEqual(taskMap.get('1')?.status, 'completed')

  // 7. Synthetic mock backend without store rows still falls back cleanly to backend.getHistory()
  const mockJsonl = path.join(tmpDir, 'mock-only.jsonl')
  fs.writeFileSync(mockJsonl, '')
  let mockCalled = 0
  const mockBackend = {
    _resolveJsonlPath: () => mockJsonl,
    getHistory: () => {
      mockCalled += 1
      return {
        entries: [
          { timestamp: iso(0), type: 'event_msg', payload: { type: 'task_started' } },
          { timestamp: iso(4), type: 'event_msg', payload: { type: 'task_complete' } },
        ],
      }
    },
  }
  const wfMock = wf.timeConsumeWaterfallFromBackend(mockBackend, 'mock-only-sid', { nowMs: baseMs + 10_000 })
  assert.strictEqual(mockCalled, 1)
  assert.strictEqual(wfMock.segments.length, 1)

  console.log('✅ large-session-streaming: all assertions passed')
}

try {
  run()
} finally {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
}
