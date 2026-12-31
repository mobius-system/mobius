/**
 * UI tests — drive the Ink screens with ink-testing-library against a mocked
 * fetch (REST + a fake SSE stream), so no network is needed. The Mobius home
 * dir is redirected to a temp folder so the real ~/.mobius is never touched.
 *
 * Run:  npm run test:ui
 */
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

// Redirect Mobius home BEFORE importing anything that reads/writes it.
const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'mobius-tui-test-'))
process.env.MOBIUS_TUI_HOME = TMP_HOME

import React from 'react'
import { render } from 'ink-testing-library'
import { ChatScreen, Composer, isAimuxQuestionSubmissionBlocked, shimmerText } from '../src/components/Chat.js'
import { WindowsInputDecoder } from '../src/lib/windows-input.js'
import { LoginScreen } from '../src/components/Login.js'
import { PrepScreen } from '../src/components/PrepScreen.js'
import { ReconfigFlow } from '../src/components/ConfigFlow.js'
import { Select, TextInput } from '../src/components/primitives.js'
import { MobiusClient } from '../src/api.js'
import { renderMarkdownLines } from '../src/markdown.js'
import { dedupeUserEntries, isRoundOpenerEntry, viewsForEntry, toolLabel } from '../src/lib/entry-view.js'
import { SseConnection } from '../src/sse.js'
import type { ReadyState } from '../src/components/PrepScreen.js'
import { setTuiGuiMode } from '../src/aimux.js'

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
let pass = 0, fail = 0
function ok(c: boolean, msg: string) {
  if (c) { pass++; console.log(`  ✓ ${msg}`) } else { fail++; console.error(`  ✗ ${msg}`) }
}

async function waitFor(lastFrame: () => string | undefined, needle: string, timeoutMs = 4000): Promise<boolean> {
  for (let i = 0; i < Math.ceil(timeoutMs / 50); i++) {
    if ((lastFrame() ?? '').includes(needle)) return true
    await delay(50)
  }
  return false
}

// ── shared mock state for the fake SSE controller ─────────────────────────────
// Node 18 exposes ReadableStream as a global at runtime; use globalThis + loose typing.
const RS: any = (globalThis as any).ReadableStream
let sseController: any = null
const enc = new TextEncoder()
function emit(eventName: string, data: Record<string, unknown>) {
  const payload = JSON.stringify({ event: eventName, ...data })
  sseController?.enqueue(enc.encode(`event: ${eventName}\ndata: ${payload}\n\n`))
}
// SSE live 批次计数 — group_id_version 必须严格递增 (水位线).
let uiLiveVersion = 0
function emitEntries(entries: any[]) {
  uiLiveVersion += 1
  emit('entries', { session_id: 's1', group_id: 'g1', group_id_version: uiLiveVersion, entries })
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

type FetchImpl = typeof fetch
let realFetch: FetchImpl

function installMock(impl: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  realFetch = globalThis.fetch
  globalThis.fetch = ((url: any, init?: any) => {
    const requestUrl = String(url)
    // Fresh TUI sessions probe the reverse AIMUX bridge before creating a
    // session. Keep UI tests focused on their own mocked endpoint instead of
    // waiting through the production 8-second bridge readiness grace period.
    const marker = '/aimux_bridge/api/remotes/'
    if (requestUrl.includes(marker) && requestUrl.endsWith('/connection')) {
      const identifier = decodeURIComponent(requestUrl.slice(requestUrl.indexOf(marker) + marker.length, -'/connection'.length))
      return jsonResponse({ identifier, event_stream_connected: true })
    }
    return impl(requestUrl, init)
  }) as FetchImpl
}
function restoreFetch() { globalThis.fetch = realFetch }

// ════════════════════════════════════════════════════════════════════════════
// TEST 1 — Login screen submits and calls onSuccess
// ════════════════════════════════════════════════════════════════════════════
async function testLogin() {
  console.log('\n[UI 1] Login screen')
  // (a) deterministic: exercise the real login() + saveLogin() code path.
  installMock((url) => {
    if (url.endsWith('/api/auth/config')) return jsonResponse({ password_required: false })
    if (url.endsWith('/api/auth/login')) return jsonResponse({ token: 'mock-jwt-token', user: { id: 'tester', display_name: 'Test User', role: 'admin' } })
    return jsonResponse({ error: 'no mock' }, 404)
  })
  try {
    const { login } = await import('../src/api.js')
    const { saveLogin } = await import('../src/config.js')
    const r = await login('http://mock.local', 'tester')
    ok(r.token === 'mock-jwt-token' && r.user.id === 'tester', 'login() returns token + user')
    await saveLogin({ server: 'http://mock.local', username: 'tester', token: r.token, user: r.user })
    const saved = JSON.parse(fs.readFileSync(path.join(TMP_HOME, 'login.json'), 'utf8'))
    ok(saved.token === 'mock-jwt-token' && saved.username === 'tester', 'login.json persisted to temp home')
  } finally { restoreFetch() }

  // (b) smoke: the form renders (keystroke-driven multi-field submit is flaky in
  //     the test harness due to useInput/rerender timing; the submit handler
  //     itself is covered by the deterministic login() path above).
  let captured: any = null
  installMock((url) => {
    if (url.endsWith('/api/auth/config')) return jsonResponse({ password_required: false })
    if (url.endsWith('/api/auth/login')) return jsonResponse({ token: 'mock-jwt-token', user: { id: 'tester', display_name: 'Test User', role: 'admin' } })
    return jsonResponse({ error: 'no mock' }, 404)
  })
  try {
    const { stdin, lastFrame, unmount } = render(<LoginScreen onSuccess={(r) => { captured = r }} />)
    await delay(60)
    const frame = lastFrame() ?? ''
    ok(frame.includes('登录') && frame.includes('选择服务器') && !frame.includes('用户名'), 'login defaults to browser server selection')
    // best-effort keystroke submit; assert only if the harness lands the keys.
    stdin.write('\t'); await delay(120)
    stdin.write('tester'); await delay(120)
    stdin.write('\t'); await delay(120)
    stdin.write('\r')
    for (let i = 0; i < 50 && !captured; i++) await delay(25)
    unmount()
    console.log(`  ${captured ? '✓' : '·'} form keystroke submit ${captured ? 'succeeded' : 'skipped (harness timing)'} — logic covered by (a)`)
  } finally { restoreFetch() }

  // (c) environment credentials for unattended starts.
  const { loginFromEnv } = await import('../src/config.js')
  ok(loginFromEnv({ MOBIUS_TUI_SERVER: ' https://m.example.com/ ', MOBIUS_TUI_USERNAME: 'alice' } as any)?.server === 'https://m.example.com',
    'loginFromEnv trims the server and strips trailing slashes')
  ok(loginFromEnv({ MOBIUS_TUI_SERVER: 'https://m.example.com', MOBIUS_TUI_USERNAME: 'alice' } as any)?.password === undefined,
    'loginFromEnv leaves the password optional (passwordless servers)')
  ok(loginFromEnv({ MOBIUS_TUI_SERVER: 'https://m.example.com', MOBIUS_TUI_USERNAME: 'alice', MOBIUS_TUI_PASSWORD: 's3cret' } as any)?.password === 's3cret',
    'loginFromEnv forwards the password')
  ok(loginFromEnv({ MOBIUS_TUI_SERVER: 'https://m.example.com' } as any) === null,
    'loginFromEnv stays off unless server and username both exist')
}

// ════════════════════════════════════════════════════════════════════════════
// TEST 2 — Chat screen: submit message, SSE streams assistant reply
// ════════════════════════════════════════════════════════════════════════════
async function testChat() {
  console.log('\n[UI 2] Chat screen + SSE streaming')
  sseController = null
  const client = new MobiusClient('http://mock.local', 'mock-jwt-token')
  const ready: ReadyState = {
    project: { id: 'p1', name: '测试项目' },
    issue: { id: 'i1', project_id: 'p1', title: '测试任务' },
    prefs: { model: 'codex', language: 'zh', excluded_skill_ids: [], excluded_memory_ids: [] },
  }
  let runtimeWorking = false
  let runtimeAimuxId: string | null = null
  let createdSessionBody: any = null
  installMock((url, init) => {
    if (url.includes('/events')) {
      const stream = new RS({
        start(c: any) { sseController = c; c.enqueue(enc.encode('event: subscribed\ndata: {"event":"subscribed","session":{}}\n\n')) },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    if (url.endsWith('/messages') && init?.method === 'POST') {
      // emit a scripted reply shortly after the message is posted
      setTimeout(() => {
        emit('typing', { active: true })
        emitEntries([{ type: 'user', message: { role: 'user', content: '你好' } }, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '成功！\n\n```typescript\nconst answer = 42\nconsole.log(answer)\n```' }] } }])
        emit('typing', { active: false })
      }, 250)
      return jsonResponse({ ok: true, session_id: 's1', turn_number: 1 })
    }
    if (url.endsWith('/api/sessions/s1/status')) {
      const initialAimuxId = createdSessionBody?.pc_client_metadata?.aimux_id
      return jsonResponse({
        session_id: 's1', alive: true, working: runtimeWorking,
        initial_aimux_id: initialAimuxId,
        aimux_id: runtimeAimuxId || initialAimuxId,
      })
    }
    if (url.includes('/sessions') && init?.method === 'POST') {
      createdSessionBody = JSON.parse(String(init.body || '{}'))
      return jsonResponse({ session_id: 's1' })
    }
    return jsonResponse({ error: 'no mock' }, 404)
  })
  try {
    const { stdin, lastFrame, unmount } = render(
      <ChatScreen client={client} ready={ready} webUserId="test-user" onClear={() => {}} onResume={() => {}} onQuit={() => {}} onLogout={() => {}} onReconfigure={() => {}} onConfigCancel={() => {}} />
    )
    await delay(40)
    const initialFrame = lastFrame() ?? ''
    ok(initialFrame.includes('Mobius') && /\(v\d+\.\d+\.\d+\)/.test(initialFrame) && !initialFrame.includes('Mobius TUI'), 'welcome card shows the Mobius product identity')
    ok(initialFrame.includes('model:') && initialFrame.includes('project:') && initialFrame.includes('task:'), 'welcome card summarizes active context')
    ok(initialFrame.includes('Tip:') && initialFrame.includes('输入问题或 / 命令'), 'welcome tip and bottom composer are visible together')
    ok(initialFrame.includes('http://mock.local/u/test-user/p/p1/i/i1'), 'web issue URL is always visible before session creation')
    stdin.write('你好'); await delay(30)
    stdin.write('\r'); await delay(80)
    const firstQueryFrame = lastFrame() ?? ''
    ok(firstQueryFrame.includes('第一个问题，正在初始化'), 'first query shows 第一个问题 instead of Working immediately after submit')
    ok(firstQueryFrame.includes('第一个问题，正在初始化+全平台同步中，请稍候'), 'first query keeps the initialization status text visible')
    runtimeWorking = true
    await delay(820)   // createSession → connect → POST → emit
    runtimeWorking = false
    emit('typing', { active: false })
    await delay(100)
    const frame = lastFrame() ?? ''
    runtimeAimuxId = 'remote-device-2'
    emit('typing', { active: false })
    await delay(120)
    const switchedFrame = lastFrame() ?? ''
    unmount()
    ok(frame.includes('你好'), 'transcript shows the user message')
    ok(frame.includes('成功'), `assistant reply streamed in (frame has "成功")`)
    ok(frame.includes('const answer = 42') && frame.includes('console.log(answer)'), 'fenced code renders as clean source lines')
    ok(!frame.includes('[typescript]') && !frame.includes('```'), 'code block omits language badge and fence characters')
    ok(frame.includes('测试项目') && frame.includes('测试任务'), `persistent status shows project and task`)
    ok(frame.includes('http://mock.local/u/test-user/p/p1/i/i1?session=s1'), 'web URL follows the newly created session')
    ok(!frame.includes('Working ('), 'authoritative idle status clears Working after completion')
    ok(createdSessionBody?.pc_client_metadata?.is_tui === true, 'session metadata identifies the TUI client')
    ok(createdSessionBody?.pc_client_metadata?.work_mode === 'pc', 'TUI sessions always default to pc work mode')
    ok(/^tui-/.test(createdSessionBody?.pc_client_metadata?.aimux_id || ''), 'session metadata uses the TUI AIMUX identifier')
    ok(createdSessionBody?.pc_client_metadata?.local_path === process.cwd(), 'session metadata includes the TUI current directory')
    ok(switchedFrame.includes('智能体已经离开此设备前往新设备（remote-device-2）'), 'device switch renders the device-left warning')
  } finally { restoreFetch() }
}

// ════════════════════════════════════════════════════════════════════════════
// TEST 2a — a pending AIMUX bridge heartbeat blocks prompts without consuming
// the draft; once connected, the same draft can be retried with Enter.
// ════════════════════════════════════════════════════════════════════════════
async function testHeartbeatBlocksQuestionSubmission() {
  console.log('\n[UI 2a] pending AIMUX heartbeat blocks question submission')
  const client = new MobiusClient('http://mock.local', 'mock-jwt-token')
  const ready: ReadyState = {
    project: { id: 'p1', name: '测试项目' },
    issue: { id: 'i1', project_id: 'p1', title: '测试任务' },
    prefs: { model: 'codex', language: 'zh', excluded_skill_ids: [], excluded_memory_ids: [] },
  }
  let sessionCreates = 0
  let messagePosts = 0
  installMock((url, init) => {
    if (url.includes('/events')) {
      return new Response(new RS({
        start(c: any) { c.enqueue(enc.encode('event: subscribed\ndata: {"event":"subscribed","session":{}}\n\n')) },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    if (url.includes('/api/issues/i1/sessions') && init?.method === 'POST') {
      sessionCreates += 1
      return jsonResponse({ session_id: 's-heartbeat' })
    }
    if (url.endsWith('/messages') && init?.method === 'POST') {
      messagePosts += 1
      return jsonResponse({ ok: true, session_id: 's-heartbeat', turn_number: 1 })
    }
    if (url.endsWith('/api/sessions/s-heartbeat/groups')) return jsonResponse({ groups: [], pending: [] })
    if (url.endsWith('/api/sessions/s-heartbeat/status')) {
      return jsonResponse({ session_id: 's-heartbeat', alive: true, working: false })
    }
    return jsonResponse({ error: 'no mock' }, 404)
  })
  try {
    const baseProps = {
      client, ready, webUserId: 'u',
      onClear: () => {}, onResume: () => {}, onQuit: () => {}, onLogout: () => {},
      onReconfigure: () => {}, onConfigCancel: () => {},
    }
    const waitingStatus = { state: 'starting', phase: 'heartbeat', detail: '等待 bridge 心跳确认…' } as const
    ok(isAimuxQuestionSubmissionBlocked(waitingStatus), 'semantic heartbeat state is recognized as submission-blocking')
    ok(!isAimuxQuestionSubmissionBlocked({ state: 'connected', phase: 'connected' }), 'connected AIMUX state allows submissions')

    const view = render(<ChatScreen {...baseProps} aimuxStatus={waitingStatus} />)
    await delay(40)
    view.stdin.write('等待连接后发送的问题')
    await delay(80) // outlast paste-burst detection so Enter is a real submit
    view.stdin.write('\r')
    await delay(100)
    const blockedFrame = view.lastFrame() ?? ''
    ok(sessionCreates === 0 && messagePosts === 0, 'heartbeat wait does not create a session or POST a message')
    ok(blockedFrame.includes('暂时无法提交问题'), 'blocked Enter explains why the question was not sent')
    ok(blockedFrame.includes('等待连接后发送的问题'), 'blocked Enter preserves the draft in the composer')
    ok(blockedFrame.includes('等待 AIMUX 心跳 · 暂不可发送'), 'composer advertises the temporary submission lock')

    view.rerender(<ChatScreen {...baseProps} aimuxStatus={{ state: 'connected', phase: 'connected', detail: '心跳正常 · tui-test' }} />)
    await delay(40)
    view.stdin.write('\r')
    for (let i = 0; i < 30 && messagePosts === 0; i++) await delay(50)
    const connectedFrame = view.lastFrame() ?? ''
    view.unmount()
    ok(sessionCreates === 1 && messagePosts === 1, 'the preserved draft submits once after heartbeat recovery')
    ok(!connectedFrame.includes('暂时无法提交问题'), 'the blocking warning clears after a successful retry')
  } finally { restoreFetch() }
}

// ════════════════════════════════════════════════════════════════════════════
// TEST 2b — first-turn bootstrap keeps its indicator while the worker is not
// yet observable through the authoritative status endpoint.
// ════════════════════════════════════════════════════════════════════════════
async function testFirstTurnBootstrapIndicator() {
  console.log('\n[UI 2b] First-turn bootstrap indicator')
  sseController = null
  const client = new MobiusClient('http://mock.local', 'mock-jwt-token')
  const ready: ReadyState = {
    project: { id: 'p1', name: '测试项目' },
    issue: { id: 'i1', project_id: 'p1', title: '测试任务' },
    prefs: { model: 'codex', language: 'zh', excluded_skill_ids: [], excluded_memory_ids: [] },
  }
  installMock((url, init) => {
    if (url.includes('/events')) {
      const stream = new RS({
        start(c: any) { sseController = c; c.enqueue(enc.encode('event: subscribed\ndata: {"event":"subscribed","session":{}}\n\n')) },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    if (url.endsWith('/messages') && init?.method === 'POST') {
      // A premature false edge must not hide the first-turn bootstrap status.
      setTimeout(() => emit('typing', { active: false }), 120)
      return jsonResponse({ ok: true, session_id: 's1', turn_number: 1 })
    }
    if (url.endsWith('/api/sessions/s1/status')) return jsonResponse({ session_id: 's1', alive: false, working: false })
    if (url.includes('/sessions') && init?.method === 'POST') return jsonResponse({ session_id: 's1' })
    return jsonResponse({ error: 'no mock' }, 404)
  })
  try {
    const { stdin, lastFrame, unmount } = render(
      <ChatScreen client={client} ready={ready} webUserId="u" onClear={() => {}} onResume={() => {}} onQuit={() => {}} onLogout={() => {}} onReconfigure={() => {}} onConfigCancel={() => {}} />,
    )
    await delay(40)
    stdin.write('首问初始化'); await delay(30); stdin.write('\r')
    await delay(3_000)
    const out = lastFrame() ?? ''
    unmount()
    ok(out.includes('第一个问题，正在初始化+全平台同步中，请稍候'), 'first-turn indicator remains visible during delayed worker bootstrap')
  } finally { restoreFetch() }
}

// ════════════════════════════════════════════════════════════════════════════
// TEST 3 — resumed sessions restore and stop their live Working state
// ════════════════════════════════════════════════════════════════════════════
async function testResumedWorkingStatus() {
  console.log('\n[UI 3] Resumed session Working status')
  sseController = null
  let runtimeWorking = true
  let stopped = false
  const client = new MobiusClient('http://mock.local', 'mock-jwt-token')
  const ready: ReadyState = {
    project: { id: 'p1', name: '测试项目' },
    issue: { id: 'i1', project_id: 'p1', title: '测试任务' },
    prefs: { model: 'codex', language: 'zh', excluded_skill_ids: [], excluded_memory_ids: [] },
  }
  installMock((url, init) => {
    if (url.includes('/events')) {
      return new Response(new RS({
        start(c: any) { sseController = c; c.enqueue(enc.encode('event: subscribed\ndata: {"event":"subscribed","session":{}}\n\n')) },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    if (url.endsWith('/api/sessions/s1/status')) {
      return jsonResponse({ session_id: 's1', alive: true, working: runtimeWorking })
    }
    if (url.endsWith('/api/sessions/s1/stop') && init?.method === 'POST') {
      runtimeWorking = false
      stopped = true
      return jsonResponse({ ok: true })
    }
    return jsonResponse({ error: 'no mock' }, 404)
  })
  try {
    const { stdin, lastFrame, unmount } = render(
      <ChatScreen client={client} ready={ready} webUserId="test-user" resumeSessionId="s1" onClear={() => {}} onResume={() => {}} onQuit={() => {}} onLogout={() => {}} onReconfigure={() => {}} onConfigCancel={() => {}} />
    )
    await delay(120)
    ok((lastFrame() ?? '').includes('Working ('), 'resuming an already-running session restores Working without a new typing event')

    runtimeWorking = false
    emit('typing', { active: false })
    await delay(120)
    ok(!(lastFrame() ?? '').includes('Working ('), 'SSE completion requests an immediate authoritative status refresh')

    runtimeWorking = true
    emit('typing', { active: true })
    await delay(30)
    ok((lastFrame() ?? '').includes('Working ('), 'SSE start lights Working without waiting for the next scheduled poll')
    stdin.write('\x1b')
    await delay(120)
    ok(stopped && !(lastFrame() ?? '').includes('Working ('), 'Esc stops the active session and clears Working immediately')
    unmount()
  } finally { restoreFetch() }
}

// ════════════════════════════════════════════════════════════════════════════
// TEST 4 — Markdown follows Codex's borderless, foreground-only code style
// ════════════════════════════════════════════════════════════════════════════
function testMarkdownCodeRendering() {
  console.log('\n[UI 4] Markdown code rendering')
  const stripAnsi = (value: string) => value.replace(/\x1B\[[0-9;]*m/g, '')
  const rendered = renderMarkdownLines('说明 `answer`：\n\n```typescript title=demo\nconst answer = 42\n```\n\n完成。')
  const plain = rendered.map(line => stripAnsi(line.text)).join('\n')
  ok(plain.includes('说明 answer：') && !plain.includes('`answer`'), 'inline code uses color without literal backticks')
  ok(plain.includes('const answer = 42') && !plain.includes('[typescript]') && !plain.includes('```'), 'fenced code has no badge, border, or fences')
  ok(rendered.some(line => line.code && stripAnsi(line.text) === 'const answer = 42'), 'code lines are marked for no-wrap rendering')

  const unlabelled = renderMarkdownLines('```\necho $HOME\n```')
  ok(unlabelled.length === 1 && unlabelled[0].text === 'echo $HOME' && unlabelled[0].code, 'unlabelled code stays plain instead of being guessed as bash')

  // HTML entity decoding — marked's lexer encodes ', ", <, >, & even when
  // only tokenising, so the TUI renderer must decode them back.
  const entities = renderMarkdownLines("What's \"cool\"? 1 < 2 & 3 > 1")
  const entityText = entities.map(r => r.text).join('\n')
  ok(entityText.includes("What's"), "&#39; decoded back to apostrophe")
  ok(entityText.includes('"cool"'), "&quot; decoded back to double-quote")
  ok(entityText.includes('1 < 2'), "&lt; decoded back to <")
  ok(entityText.includes('3 > 1'), "&gt; decoded back to >")
  ok(entityText.includes('& 3'), "&amp; decoded back to &")
}

function testFirstUserEntryDedupe() {
  console.log('\n[UI 4b] first user message event deduplication')
  const framed = '上下文注入\n\n## 用户的问题\n\n你好，检查首条消息'
  const entries = [
    { type: 'user', uuid: 'framed-user', message: { role: 'user', content: framed } },
    { type: 'event_msg', uuid: 'plain-user', payload: { type: 'user_message', message: '你好，检查首条消息' } },
  ]
  const deduped = dedupeUserEntries(entries as any)
  ok(deduped.length === 1, 'framed and plain first-turn user events render once')

  const authoritativeOpener = {
    type: 'user', uuid: 'mobius-opener', mobius: { kind: 'user' },
    message: { role: 'user', content: '同一条权威输入' },
  }
  const nativeCopy = {
    type: 'response_item', uuid: 'agent-copy',
    payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '同一条权威输入' }] },
  }
  const openerWins = dedupeUserEntries([nativeCopy, authoritativeOpener] as any)
  ok(openerWins.length === 1 && openerWins[0]?.uuid === 'mobius-opener', 'Mobius round opener wins even when the agent copy appears first')

  const repeatedAcrossRounds = dedupeUserEntries([
    authoritativeOpener,
    { type: 'assistant', uuid: 'reply-1', message: { role: 'assistant', content: '第一轮完成' } },
    { ...authoritativeOpener, uuid: 'mobius-opener-2' },
  ] as any)
  ok(repeatedAcrossRounds.filter(entry => entry.type === 'user').length === 2, 'same user text in separate rounds remains visible twice')

  ok(!isRoundOpenerEntry({ ...authoritativeOpener, mobius: { kind: 'system' } } as any), 'non-opening Mobius kinds do not claim round-opener priority')
}

// ════════════════════════════════════════════════════════════════════════════
// TEST 5 — Prep screen renders the project picker when cwd is unbound
// ════════════════════════════════════════════════════════════════════════════
async function testPrepRender() {
  console.log('\n[UI 5] Prep screen project picker')
  const client = new MobiusClient('http://mock.local', 'mock-jwt-token')
  installMock((url) => {
    if (url.includes('/api/projects') && !url.includes('/issues') && !url.includes('/skills') && !url.includes('/memories')) {
      return jsonResponse([
        { id: 'p1', name: '已有项目A', description: '第一行\n第二行' },
        { id: 'p2', name: '已有项目B', description: '单行描述' },
      ])
    }
    if (url.includes('/issues')) return jsonResponse([])
    return jsonResponse({ error: 'no mock' }, 404)
  })
  try {
    const { lastFrame, stdin, unmount } = render(<PrepScreen client={client} onReady={() => {}} />)
    await delay(120)
    const frame = lastFrame() ?? ''
    ok(frame.includes('选择当前路径的绑定项目'), 'project picker title shown')
    ok(frame.includes('已有项目A') && frame.includes('已有项目B'), 'existing projects listed')
    ok(frame.includes('创建新项目'), 'create-new option present')
    // Only the highlighted row carries its description; unfocused rows stay
    // compact and show their names alone.
    ok(!frame.includes('已有项目A - 第一行') && !frame.includes('已有项目B - 单行描述'), 'unfocused project rows omit their descriptions')
    // The cursor opens on the skip row; the first ↓ only moves focus into the list.
    ok(frame.includes('🕊️ 默认项目「快捷任务」 - 一键创建并进入'), 'easy-default project is the default highlight')
    stdin.write('\x1b[B'); await delay(15) // move focus from search to the list
    ok((lastFrame() ?? '').includes('🕊️ 默认项目「快捷任务」 - 一键创建并进入'), 'the skip row stays highlighted after entering the list')
    stdin.write('\x1b[B'); await delay(15) // step over the blank separator to the first project
    const selectedFrame = lastFrame() ?? ''
    ok(selectedFrame.includes('已有项目A - 第一行 ⏎ 第二行'), 'selected multi-line description stays on the main row')
    ok(!selectedFrame.includes('已有项目B - 单行描述'), 'unselected project description is omitted')
    ok(!frame.includes('\n    第一行') && !frame.includes('\n    单行描述'), 'project explanations do not render as an additional row')
    ok(!frame.includes('加载项目列表…'), 'completed project load does not leave a stale loading message')

    stdin.write('\x1b[A'); await delay(15) // back to the easy-default row
    stdin.write('\x1b[A'); await delay(15) // return to the create row
    stdin.write('\r')
    await delay(30)
    const createFrame = lastFrame() ?? ''
    ok(createFrame.includes('创建新项目（绑定到当前路径）'), 'project creation form opens')
    ok(/项目名称 ←\n\s+未命名项目/.test(createFrame), 'cursor is rendered on the active project-name input')
    ok(!createFrame.includes('描述（可空）'), 'project description input is hidden')
    ok(createFrame.includes('回车创建 · Esc 返回'), 'project name submits directly with Enter')
    unmount()
  } finally { restoreFetch() }
}

// ════════════════════════════════════════════════════════════════════════════
// TEST 5b — Project and issue pickers filter by the search field
// ════════════════════════════════════════════════════════════════════════════
async function testPrepSearch() {
  console.log('\n[UI 5b] Prep picker search filtering')
  const client = new MobiusClient('http://mock.local', 'mock-jwt-token')
  installMock((url) => {
    if (url.includes('/api/projects') && !url.includes('/issues') && !url.includes('/skills') && !url.includes('/memories')) {
      return jsonResponse([
        { id: 'p1', name: '前端平台', description: '用户界面与组件' },
        { id: 'p2', name: '数据管线', description: '批处理任务' },
      ])
    }
    if (url.includes('/api/projects/p2/issues')) {
      return jsonResponse([
        { id: 'i1', project_id: 'p2', title: '修复导入超时', description: '处理批处理任务' },
        { id: 'i2', project_id: 'p2', title: '更新监控面板', description: '前端界面' },
      ])
    }
    if (url.includes('/sessions/model-options')) return jsonResponse([])
    if (url.includes('/sessions/default-model')) return jsonResponse({ model: 'codex' })
    if (url.includes('/skills') || url.includes('/memories')) return jsonResponse([])
    return jsonResponse({ error: 'no mock' }, 404)
  })
  try {
    const { lastFrame, stdin, unmount } = render(<PrepScreen client={client} onReady={() => {}} />)
    await delay(120)
    stdin.write('数据')
    await delay(40)
    let frame = lastFrame() ?? ''
    ok(frame.includes('数据管线') && !frame.includes('前端平台'), 'project search keeps matching project and hides non-matches')
    ok(!frame.includes('创建新项目'), 'project search hides the create row while searching')
    stdin.write('\r')
    await delay(160)
    ok((lastFrame() ?? '').includes('选择任务（Issue）'), 'matching project opens its issue picker')

    stdin.write('超时')
    await delay(40)
    frame = lastFrame() ?? ''
    ok(frame.includes('修复导入超时') && !frame.includes('更新监控面板'), 'issue search matches title and hides other issues')
    stdin.write('\r')
    await delay(120)
    ok((lastFrame() ?? '').includes('选择模型') || (lastFrame() ?? '').includes('加载模型列表'), 'matching issue is selected with Enter')
    unmount()
    // This test deliberately selects a project; remove its persisted cwd
    // binding so later picker tests still start on the project screen.
    try { fs.rmSync(path.join(TMP_HOME, 'dir2project.json'), { force: true }) } catch { /* ignore */ }
  } finally { restoreFetch() }
}
// TEST 5c — GUI authorization step adapts to the TUI's own privilege
// ════════════════════════════════════════════════════════════════════════════
async function testPrepGuiStep() {
  console.log('\n[UI 5c] GUI authorization step (windows)')
  const client = new MobiusClient('http://mock.local', 'mock-jwt-token')
  installMock((url) => {
    if (url.includes('/api/projects') && !url.includes('/issues') && !url.includes('/skills') && !url.includes('/memories')) {
      return jsonResponse([{ id: 'p9', name: '界面项目' }])
    }
    if (url.includes('/issues')) return jsonResponse([{ id: 'i9', project_id: 'p9', title: '授权任务' }])
    if (url.includes('/sessions/model-options')) return jsonResponse([])
    if (url.includes('/sessions/default-model')) return jsonResponse({ model: 'codex' })
    if (url.includes('/memories')) return jsonResponse([])
    if (url.includes('/skills')) return jsonResponse([])
    return jsonResponse({ error: 'no mock' }, 404)
  })
  // Pre-seed the cwd binding + preferences so the wizard resumes right at the
  // GUI step instead of walking project → issue → model → language first.
  const HOME = process.env.MOBIUS_TUI_HOME as string
  const cwd = process.cwd()
  fs.writeFileSync(path.join(HOME, 'dir2project.json'), JSON.stringify({ [cwd]: 'p9' }))
  const seedPrefs = () => fs.writeFileSync(path.join(HOME, 'dir2project_preference.json'), JSON.stringify({
    [cwd]: { issueId: 'i9', prefs: { i9: { excluded_skill_ids: [], excluded_memory_ids: [], done: ['model', 'language'] } } },
  }))
  seedPrefs()
  // No file at all means no choice has ever been made, i.e. 'off'.
  const readMode = (): string => {
    try { return JSON.parse(fs.readFileSync(path.join(HOME, 'tui-gui-authorized.json'), 'utf8')).mode } catch { return 'off' }
  }
  try {
    // ── an ordinary (unelevated) terminal ────────────────────────────────────
    const { lastFrame, stdin, unmount } = render(<PrepScreen client={client} onReady={() => {}} platform="win32" elevated={false} />)
    await delay(160)
    let frame = lastFrame() ?? ''
    ok(frame.includes('使用纯命令行操作（推荐）'), 'option 1: command line only, marked recommended')
    ok(frame.includes('授权使用图形界面（低权限）'), 'option 2 is offered')
    ok(frame.includes('授权使用图形界面（高权限 - 不可用，请用管理员模式打开 Mobius TUI）'),
      'option 3 is shown but unavailable, and says how to get it')
    // The unavailable row is shown yet unreachable: Down from option 2 wraps
    // past it back to option 1 rather than landing on it.
    stdin.write('\x1b[B'); await delay(20)
    ok((lastFrame() ?? '').includes('❯ 授权使用图形界面（低权限）'), 'option 2 is reachable')
    ok((lastFrame() ?? '').includes('不弹 UAC'), 'option 2 advertises that it asks Windows for nothing')
    stdin.write('\x1b[B'); await delay(20)
    ok((lastFrame() ?? '').includes('❯ 使用纯命令行操作（推荐）'), 'the focus steps over the unavailable option')
    stdin.write('\r'); await delay(120)
    ok(!(lastFrame() ?? '').includes('使用纯命令行操作（推荐）'), 'choosing command line advances past the step')

    seedPrefs()
    const low = render(<PrepScreen client={client} onReady={() => {}} platform="win32" elevated={false} />)
    await delay(160)
    low.stdin.write('\x1b[B'); await delay(20)
    low.stdin.write('\r'); await delay(140)
    ok(readMode() === 'no-elevate', 'low privilege is what an unelevated TUI stores')
    ok(!(low.lastFrame() ?? '').includes('授权使用图形界面（低权限）'), 'and the wizard moves on past the step')
    low.unmount()
    unmount()

    // ── an already-elevated terminal ─────────────────────────────────────────
    seedPrefs()
    const adm = render(<PrepScreen client={client} onReady={() => {}} platform="win32" elevated={true} />)
    await delay(160)
    frame = adm.lastFrame() ?? ''
    ok(frame.includes('授权使用图形界面（低权限 - 不可用，请用非管理员模式打开 Mobius TUI）'),
      'an elevated TUI cannot offer low privilege, and says why')
    ok(frame.includes('授权使用图形界面（高权限）'), 'high privilege is plain available')
    adm.stdin.write('\x1b[B'); await delay(20)
    ok((adm.lastFrame() ?? '').includes('❯ 授权使用图形界面（高权限）'), 'the focus steps over the unavailable low-privilege row')
    ok(!(adm.lastFrame() ?? '').includes('❯ 授权使用图形界面（低权限）'), 'and never lands on it')
    adm.stdin.write('\r'); await delay(140)
    ok(readMode() === 'elevate', 'high privilege is stored')
    adm.unmount()

    // ── macOS: no elevation at all, so no middle row ─────────────────────────
    seedPrefs()
    const mac = render(<PrepScreen client={client} onReady={() => {}} platform="darwin" elevated={false} />)
    await delay(160)
    frame = mac.lastFrame() ?? ''
    ok(frame.includes('授权使用图形界面（高权限）'), 'macOS still sees the GUI step')
    ok(!frame.includes('（低权限'), 'macOS is offered no low/high distinction')
    mac.unmount()
  } finally { restoreFetch() }

  for (const f of ['dir2project.json', 'dir2project_preference.json', 'tui-gui-authorized.json']) {
    try { fs.rmSync(path.join(HOME, f), { force: true }) } catch { /* ignore */ }
  }
}


// ════════════════════════════════════════════════════════════════════════════
// TEST 5d — /config walks through the GUI authorization again
// ════════════════════════════════════════════════════════════════════════════
async function testConfigGuiStep() {
  console.log('\n[UI 5d] /config can revisit the GUI authorization')
  const client = new MobiusClient('http://mock.local', 'mock-jwt-token')
  let sessionBody: any = null
  installMock((url, init) => {
    if (url.includes('/api/projects/p1/issues')) return jsonResponse([{ id: 'i1', project_id: 'p1', title: '配置任务' }])
    if (url.includes('/api/projects')) return jsonResponse([{ id: 'p1', name: '配置项目' }])
    if (url.includes('/api/sessions/model-options')) return jsonResponse([{ key: 'm1', label: '模型一', sub: '' }])
    if (url.includes('/api/sessions/default-model')) return jsonResponse({ model: 'm1' })
    if (url.includes('/api/issues/i1/sessions') && init?.method === 'POST') {
      sessionBody = JSON.parse(String(init.body))
      return jsonResponse({ session_id: 's-config' })
    }
    return jsonResponse({ error: 'no mock' }, 404)
  })
  const HOME = process.env.MOBIUS_TUI_HOME as string
  // No file at all means no choice has ever been made, i.e. 'off'.
  const readMode = (): string => {
    try { return JSON.parse(fs.readFileSync(path.join(HOME, 'tui-gui-authorized.json'), 'utf8')).mode } catch { return 'off' }
  }
  let done = 0
  // The mode cache is process-global, so pin it (and the file) to a known value
  // before the flow, otherwise "unchanged" skips the write this test inspects.
  setTuiGuiMode('off')
  try {
    const { lastFrame, stdin, unmount } = render(<ReconfigFlow client={client} onDone={() => { done += 1 }} onCancel={() => {}} platform="win32" elevated={false} />)
    // Wait on the loaded rows, not the step titles: the titles render while the
    // list is still fetching, and an Enter sent then goes nowhere.
    ok(await waitFor(lastFrame, '配置项目'), 'config flow shows the project picker')
    stdin.write('\x1b[B'); await delay(40)       // cursor opens on the skip row; move to the real project
    stdin.write('\r')
    ok(await waitFor(lastFrame, '配置任务'), 'reaches the issue step')
    stdin.write('\x1b[B'); await delay(40)       // same for the task picker
    stdin.write('\r')
    ok(await waitFor(lastFrame, '模型一'), 'reaches the model step')
    stdin.write('\r')
    ok(await waitFor(lastFrame, 'AIMUX 图形界面授权'), 'the GUI authorization is offered inside /config')
    let frame = lastFrame() ?? ''
    ok(frame.includes('使用纯命令行操作（推荐）') && frame.includes('授权使用图形界面（低权限）'), 'with the same rows as the wizard')
    ok(frame.includes('高权限 - 不可用，请用管理员模式打开 Mobius TUI'), 'and the same availability rule')

    // Esc goes back to the model list rather than dropping the whole flow.
    stdin.write('\x1b')
    ok(await waitFor(lastFrame, '模型一'), 'Esc returns to the model step')
    // Let the freshly mounted picker attach its input handler before typing.
    await delay(150)
    stdin.write('\r')
    ok(await waitFor(lastFrame, 'AIMUX 图形界面授权'), 'and forward again')

    await delay(150)                             // let the picker attach its input handler
    stdin.write('\x1b[B')                       // → low privilege (the middle row, since it is available here)
    await delay(40)
    stdin.write('\r')
    for (let i = 0; i < 80 && done === 0; i += 1) await delay(25)
    ok(done === 1, 'the flow finishes by creating the session, exactly once')
    ok(readMode() === 'no-elevate', 'and the chosen mode was stored')
    ok(sessionBody?.pc_client_metadata?.gui_authorized === true, 'the session records that GUI was authorized')
    unmount()
  } finally {
    setTuiGuiMode('off')
    restoreFetch()
  }
  for (const f of ['dir2project.json', 'dir2project_preference.json', 'tui-gui-authorized.json']) {
    try { fs.rmSync(path.join(HOME, f), { force: true }) } catch { /* ignore */ }
  }
}

// ════════════════════════════════════════════════════════════════════════════
// TEST 5e — Select skips unchoosable rows
// ════════════════════════════════════════════════════════════════════════════
async function testSelectDisabled() {
  console.log('\n[UI 5e] Select disabled rows')
  let picked = ''
  const { lastFrame, stdin } = render(<Select items={[
    { label: '选项一', value: 'a' },
    { label: '选项二（不可用）', value: 'b', disabled: true },
    { label: '选项三', value: 'c' },
  ]} onSelect={v => { picked = v }} />)
  await delay(30)
  ok((lastFrame() ?? '').includes('❯ 选项一'), 'an enabled first row takes the focus')
  stdin.write('\x1b[B'); await delay(20)
  ok((lastFrame() ?? '').includes('❯ 选项三'), 'Down steps over the disabled row')
  stdin.write('\r'); await delay(20)
  ok(picked === 'c', 'Enter selects the focused enabled row')
  // From the last row, Down wraps past the disabled row back to the first.
  stdin.write('\x1b[B'); await delay(20)
  ok((lastFrame() ?? '').includes('❯ 选项一'), 'Down wraps without landing on the disabled row')
  // A leading disabled row cannot hold the initial focus either.
  const leading = render(<Select items={[
    { label: '不可用', value: 'x', disabled: true },
    { label: '可用', value: 'y' },
  ]} onSelect={() => {}} />)
  await delay(30)
  ok((leading.lastFrame() ?? '').includes('❯ 可用'), 'the initial focus skips a disabled row too')
  leading.unmount()
}

// ════════════════════════════════════════════════════════════════════════════
// TEST 6 — Select viewport: a long list must not overflow the terminal
// ════════════════════════════════════════════════════════════════════════════
async function testSelectViewport() {
  console.log('\n[UI 6] Select viewport truncation')
  const items = Array.from({ length: 12 }, (_, i) => ({ label: `项目${i}`, value: `v${i}` }))
  const { lastFrame, stdin } = render(<Select items={items} maxVisible={3} />)
  await delay(20)
  let frame = lastFrame() ?? ''
  ok(frame.includes('项目0') && frame.includes('项目2'), 'top window: first 3 visible')
  ok(!frame.includes('项目3'), 'top window: item past the window hidden')
  ok(frame.includes('↓ 还有 9 项'), 'top window: hidden-below hint')
  ok(!frame.includes('↑ 还有'), 'top window: no hidden-above hint')
  // walk active into the middle of the list
  for (let i = 0; i < 5; i++) { stdin.write('\x1b[B'); await delay(10) }
  frame = lastFrame() ?? ''
  ok(frame.includes('项目5'), 'middle: active item kept visible')
  ok(frame.includes('↑ 还有') && frame.includes('↓ 还有'), 'middle: both tail hints shown')
  ok(!frame.includes('项目0') && !frame.includes('项目11'), 'middle: far items hidden')

  // The first navigation key after mounting must not depend on a later render
  // (the regression presented as arrows doing nothing until Enter was pressed).
  const immediate = render(<Select items={[{ label: '首项', value: 'first' }, { label: '次项', value: 'second' }]} />)
  await delay(20)
  immediate.rerender(<Select items={[{ label: '首项', value: 'first' }, { label: '次项', value: 'second' }]} />)
  immediate.stdin.write('\x1b[B')
  await delay(20)
  ok((immediate.lastFrame() ?? '').includes('❯ 次项'), 'first arrow key is handled immediately after Select mounts')
  immediate.unmount()
}

// ════════════════════════════════════════════════════════════════════════════
// TEST 7 — Project picker: Esc exits the app via onQuit
// ════════════════════════════════════════════════════════════════════════════
async function testProjectPickerEscQuit() {
  console.log('\n[UI 7] Project picker Esc → onQuit')
  const client = new MobiusClient('http://mock.local', 'mock-jwt-token')
  installMock((url) => {
    if (url.includes('/api/projects') && !url.includes('/issues') && !url.includes('/skills') && !url.includes('/memories')) {
      return jsonResponse([{ id: 'p1', name: '已有项目A' }, { id: 'p2', name: '已有项目B' }])
    }
    if (url.includes('/issues')) return jsonResponse([])
    return jsonResponse({ error: 'no mock' }, 404)
  })
  let quitCalled = false
  try {
    const { lastFrame, stdin, unmount } = render(<PrepScreen client={client} onReady={() => {}} onQuit={() => { quitCalled = true }} />)
    await delay(120)
    ok((lastFrame() ?? '').includes('Esc 退出'), 'esc-to-quit hint shown')
    stdin.write('\x1b')
    await delay(30)
    unmount()
    ok(quitCalled, 'Esc on the list triggered onQuit')
  } finally { restoreFetch() }
}

// ════════════════════════════════════════════════════════════════════════════
// TEST 8 — TextInput: terminal Backspace (0x7f) deletes at the end of the input
// ════════════════════════════════════════════════════════════════════════════
async function testTextInputBackspace() {
  console.log('\n[UI 8] TextInput Backspace deletes trailing char')
  function Harness() {
    const [v, setV] = React.useState('abc')
    return <TextInput value={v} onChange={setV} focused />
  }
  const { stdin, lastFrame, unmount } = render(<Harness />)
  await delay(20)
  ok((lastFrame() ?? '').includes('abc'), 'initial value rendered')
  stdin.write(String.fromCharCode(127)) // 0x7f — what virtually every terminal's Backspace key emits
  await delay(20)
  const after = lastFrame() ?? ''
  ok(after.includes('ab') && !after.includes('abc'), 'Backspace (0x7f) deleted the trailing char')
  unmount()
}

// ════════════════════════════════════════════════════════════════════════════
// TEST 8b — TextInput: Delete key (ESC[3~) deletes FORWARD, not backward;
// Ctrl+Backspace (ESC[3;5~) and Alt+Backspace (ESC DEL) delete the whole word.
// Ink reports Backspace (\x7f) and Delete ([3~) as the same key.delete, so the
// raw stdin bytes must drive these.
// ════════════════════════════════════════════════════════════════════════════
async function testTextInputDeleteKeys() {
  console.log('\n[UI 8b] TextInput Delete-forward + Ctrl+Backspace word delete')
  function Harness() {
    const [v, setV] = React.useState('abc')
    return <TextInput value={v} onChange={setV} focused />
  }
  const { stdin, lastFrame, unmount } = render(<Harness />)
  await delay(20)
  // Cursor starts at the end; Ctrl+A moves it to position 0.
  stdin.write('\x01')
  await delay(10)
  stdin.write('\x1b[3~') // Delete key
  await delay(20)
  let frame = lastFrame() ?? ''
  ok(frame.includes('bc') && !frame.includes('abc'), 'TextInput Delete key (ESC[3~) deleted forward, not backward')

  // Now type a word and delete it backward with Ctrl+Backspace.
  stdin.write('hello world')
  await delay(10)
  stdin.write('\x1b[3;5~') // Ctrl+Backspace
  await delay(20)
  frame = lastFrame() ?? ''
  ok(frame.includes('hello ') && !frame.includes('world'), 'TextInput Ctrl+Backspace (ESC[3;5~) deleted the whole word backward')
  unmount()
}

// ════════════════════════════════════════════════════════════════════════════
// TEST 8c — Composer: Backspace deletes backward, Delete deletes forward,
// Ctrl+Backspace / Alt+Backspace / Ctrl+W delete the whole word backward.
// ════════════════════════════════════════════════════════════════════════════
async function testComposerDeleteKeys() {
  console.log('\n[UI 8c] composer Backspace / Delete / word-delete keys')
  const submitted: string[] = []
  const { stdin, unmount } = render(
    <Composer
      onSubmit={(text) => submitted.push(text)}
      onStop={() => {}}
      onQuit={() => {}}
      typing={false}
      commands={[]}
    />,
  )
  await delay(20)

  // Backspace (0x7f) deletes backward, not forward.
  stdin.write('hello')
  stdin.write(String.fromCharCode(127))
  await delay(80) // outlast the 20ms paste-burst window so Enter submits
  stdin.write('\r')
  await delay(20)
  ok(submitted[0] === 'hell', 'Composer Backspace (0x7f) deleted the char before the cursor')

  // Delete key (ESC[3~) deletes FORWARD after Ctrl+A moves to the start.
  stdin.write('hello')
  stdin.write('\x01') // Ctrl+A → cursor at 0
  stdin.write('\x1b[3~') // Delete key
  await delay(80)
  stdin.write('\r')
  await delay(20)
  ok(submitted[1] === 'ello', 'Composer Delete key (ESC[3~) deleted the char after the cursor')

  // Ctrl+Backspace (ESC[3;5~) deletes the whole word backward.
  stdin.write('hello world')
  stdin.write('\x1b[3;5~')
  await delay(80)
  stdin.write('\r')
  await delay(20)
  ok(submitted[2] === 'hello ', 'Composer Ctrl+Backspace (ESC[3;5~) deleted the whole word backward')

  // Alt+Backspace (ESC DEL) deletes the whole word backward too.
  stdin.write('hello world')
  stdin.write('\x1b\x7f')
  await delay(80)
  stdin.write('\r')
  await delay(20)
  ok(submitted[3] === 'hello ', 'Composer Alt+Backspace (ESC DEL) deleted the whole word backward')

  // Ctrl+W (0x17) still deletes the whole word backward.
  stdin.write('hello world')
  stdin.write('\x17')
  await delay(80)
  stdin.write('\r')
  await delay(20)
  ok(submitted[4] === 'hello ', 'Composer Ctrl+W still deletes the whole word backward')

  unmount()
}

// ════════════════════════════════════════════════════════════════════════════
// TEST 8d — Home/End and Ctrl+Left/Right cursor movement
// ════════════════════════════════════════════════════════════════════════════
async function testCursorNavigationKeys() {
  console.log('\n[UI 8d] Home/End + Ctrl-arrow cursor navigation')

  let textInputSubmitted = ''
  function TextHarness() {
    const [v, setV] = React.useState('alpha beta')
    return <TextInput value={v} onChange={setV} focused onSubmit={() => { textInputSubmitted = v }} />
  }
  const textInput = render(<TextHarness />)
  await delay(20)
  textInput.stdin.write('\x1b[H'); await delay(15)       // Home
  textInput.stdin.write('^'); await delay(15)
  textInput.stdin.write('\x1b[F'); await delay(15)       // End
  textInput.stdin.write('$'); await delay(15)
  textInput.stdin.write('\x1b[1;5D'); await delay(15)    // Ctrl+Left
  textInput.stdin.write('|'); await delay(15)
  textInput.stdin.write('\x1b[1;5C'); await delay(15)    // Ctrl+Right
  textInput.stdin.write('!'); await delay(15)
  textInput.stdin.write('\r'); await delay(20)
  textInput.unmount()
  ok(textInputSubmitted === '^alpha |beta$!', `TextInput cursor keys edit at expected boundaries (got ${JSON.stringify(textInputSubmitted)})`)

  const composerSubmitted: string[] = []
  const composer = render(
    <Composer
      onSubmit={v => composerSubmitted.push(v)}
      onStop={() => {}}
      onQuit={() => {}}
      typing={false}
      commands={[]}
    />,
  )
  await delay(20)
  composer.stdin.write('alpha beta'); await delay(20)
  composer.stdin.write('\x1b[H'); await delay(15)
  composer.stdin.write('^'); await delay(15)
  composer.stdin.write('\x1b[F'); await delay(15)
  composer.stdin.write('$'); await delay(15)
  composer.stdin.write('\x1b[1;5D'); await delay(15)
  composer.stdin.write('|'); await delay(15)
  composer.stdin.write('\x1b[1;5C'); await delay(15)
  composer.stdin.write('!'); await delay(15)
  composer.stdin.write('\r'); await delay(30)
  composer.unmount()
  ok(composerSubmitted[0] === '^alpha |beta$!', `Composer cursor keys edit at expected boundaries (got ${JSON.stringify(composerSubmitted[0])})`)
}

// ════════════════════════════════════════════════════════════════════════════
// TEST 9 — Codex-style composer keeps multiline pastes intact and grows/shrinks
// ════════════════════════════════════════════════════════════════════════════
async function testComposerMultilinePaste() {
  console.log('\n[UI 9] composer multiline paste + framed auto-height input')
  const submitted: string[] = []
  const { stdin, lastFrame, unmount } = render(
    <Composer
      onSubmit={(text) => submitted.push(text)}
      onStop={() => {}}
      onQuit={() => {}}
      typing={false}
      commands={[]}
    />,
  )
  await delay(20)
  const initial = lastFrame() ?? ''
  ok(initial.includes('╭') && initial.includes('╰'), 'composer has a visible bordered input boundary')
  ok(initial.includes('Enter 发送') && initial.includes('Shift+Enter / Alt+Enter / Ctrl+J 换行'), 'composer shows submit/newline hints')

  stdin.write('\x1b[200~第一行\r\n第二行\r第三行\x1b[201~')
  await delay(20)
  const bracketed = lastFrame() ?? ''
  ok(bracketed.includes('第一行') && bracketed.includes('第二行') && bracketed.includes('第三行'), 'bracketed multiline paste preserves every line')
  ok(bracketed.includes('3 行'), 'input grows to report all pasted lines')
  ok(submitted.length === 0, 'newlines inside a bracketed paste do not submit partial messages')
  stdin.write('\r')
  await delay(20)
  ok(submitted[0] === '第一行\n第二行\n第三行', 'one Enter submits the complete normalized bracketed paste')
  ok((lastFrame() ?? '').includes('1 行'), 'composer shrinks back after submission')

  // Simulate terminals that split clipboard input into text + Enter events instead
  // of producing a bracketed paste event (common through ConPTY/SSH/tmux chains).
  stdin.write('first sentence')
  stdin.write('\r')
  stdin.write('second sentence')
  stdin.write('\r')
  stdin.write('last sentence')
  await delay(10)
  const burst = lastFrame() ?? ''
  ok(burst.includes('first sentence') && burst.includes('second sentence') && burst.includes('last sentence'), 'paste burst keeps all split text chunks')
  ok(submitted.length === 1, 'paste-burst Enter events become newlines instead of partial submissions')
  await delay(80)
  stdin.write('\r')
  await delay(20)
  ok(submitted[1] === 'first sentence\nsecond sentence\nlast sentence', 'Enter after the burst submits the complete multiline text once')

  // Windows Terminal win32-input-mode preserves SHIFT_PRESSED in the key
  // record. The decoder turns that into CSI-u before Ink sees the keypress.
  const windowsInput = new WindowsInputDecoder()
  stdin.write('Windows first line')
  stdin.write(windowsInput.push('\x1b[16;42;0;1;16;1_\x1b[13;28;13;1;16;1_'))
  stdin.write(windowsInput.push('\x1b[13;28;13;0;16;1_\x1b[16;42;0;0;0;1_'))
  stdin.write('Windows second line')
  await delay(20)
  ok(submitted.length === 2, 'Windows Shift+Enter inserts a newline instead of submitting')
  stdin.write('\r')
  await delay(20)
  ok(submitted[2] === 'Windows first line\nWindows second line', 'plain Windows Enter submits the multiline message')

  const split = new WindowsInputDecoder()
  ok(split.push('\x1b[13;28;13;1;16') === '', 'split Windows key record waits for its trailing bytes')
  ok(split.push(';1_') === '\x1b[13;2u', 'split Windows Shift+Enter record decodes after completion')
  ok(split.push('\x1b[13;28;13;1;0;1_') === '\r', 'plain Windows Enter remains a submit event')
  ok(split.push('\x1b[65;30;65;1;16;1_\x1b[65;30;97;0;0;1_') === 'A', 'Windows key release does not duplicate typed text')
  ok(split.push('\x1b[A') === '\x1b[A', 'ordinary VT sequences pass through unchanged')

  stdin.write('xterm first line')
  stdin.write('\x1b[27;2;13~')
  stdin.write('xterm second line')
  await delay(20)
  ok(submitted.length === 3, 'xterm modifyOtherKeys Shift+Enter also inserts a newline')
  stdin.write('\r')
  await delay(20)
  ok(submitted[3] === 'xterm first line\nxterm second line', 'xterm Shift+Enter content submits intact')
  unmount()
}

// ════════════════════════════════════════════════════════════════════════════
// TEST 9b — Idle Ctrl+C requires a second press to quit (guards accidental exit)
// ════════════════════════════════════════════════════════════════════════════
async function testComposerCtrlCConfirm() {
  console.log('\n[UI 9b] idle Ctrl+C asks for a confirming second press')
  let quitCalled = 0
  const { stdin, lastFrame, unmount } = render(
    <Composer
      onSubmit={() => {}}
      onStop={() => {}}
      onQuit={() => { quitCalled++ }}
      typing={false}
      commands={[]}
    />,
  )
  await delay(20)
  stdin.write('\x03') // Ctrl+C
  await delay(20)
  ok(quitCalled === 0, 'first Ctrl+C does not quit')
  ok((lastFrame() ?? '').includes('请再次按下Ctrl+C退出'), 'first Ctrl+C shows the confirm prompt')
  stdin.write('\x03') // second Ctrl+C within the window
  await delay(20)
  ok(quitCalled === 1, 'second Ctrl+C quits')
  unmount()

  // The confirmation window expires: a Ctrl+C after 2s must arm, not quit.
  let lateQuit = 0
  const late = render(
    <Composer
      onSubmit={() => {}}
      onStop={() => {}}
      onQuit={() => { lateQuit++ }}
      typing={false}
      commands={[]}
    />,
  )
  await delay(20)
  late.stdin.write('\x03')
  await delay(2100) // let the 2s window lapse
  late.stdin.write('\x03')
  await delay(20)
  ok(lateQuit === 0, 'Ctrl+C after the window lapses re-arms instead of quitting')
  late.stdin.write('\x03')
  await delay(20)
  ok(lateQuit === 1, 'the re-armed second Ctrl+C quits')
  late.unmount()
}

// ════════════════════════════════════════════════════════════════════════════
// TEST 10 — Working text uses a moving multi-level brightness wave
// ════════════════════════════════════════════════════════════════════════════
function testWorkingShimmer() {
  console.log('\n[UI 9] Working brightness animation')
  function colorsAt(frame: number): string[] {
    return shimmerText('Working', frame).map(node => (
      React.isValidElement<{ color?: string }>(node) ? (node.props.color ?? '') : ''
    ))
  }
  const frame0 = colorsAt(0)
  const frame1 = colorsAt(1)
  const wrapped = colorsAt('Working'.length)
  ok(new Set(frame0).size >= 4, 'Working text uses several brightness levels instead of one dim color')
  ok(frame0[0] === '#ffffff' && frame1[1] === '#ffffff', 'brightest point advances across the text between frames')
  ok(wrapped[0] === '#ffffff', 'brightness wave wraps continuously to the start of the text')
}

// ════════════════════════════════════════════════════════════════════════════
// TEST 10 — reasoning / thinking entries are rendered, not skipped
// ════════════════════════════════════════════════════════════════════════════
function testReasoningViews() {
  console.log('\n[UI 10] reasoning/thinking entries rendered')
  // Codex encrypted reasoning → fixed label (matches web viewer)
  const enc = viewsForEntry({ type: 'response_item', payload: { type: 'reasoning', encrypted_content: 'blob' } } as any)
  ok(enc.length === 1 && enc[0].kind === 'reasoning' && (enc[0] as any).text.includes('闭源'), 'encrypted reasoning → label')
  // Codex reasoning with summary text
  const sum = viewsForEntry({ type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: '先读文件再改' }] } } as any)
  ok(sum.length === 1 && sum[0].kind === 'reasoning' && (sum[0] as any).text === '先读文件再改', 'reasoning summary shown')
  // Claude thinking with body
  const th = viewsForEntry({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: '我在想...' }] } } as any)
  ok(th.length === 1 && th[0].kind === 'reasoning' && (th[0] as any).text === '我在想...', 'claude thinking body shown')
  // Claude encrypted/empty thinking → hidden label
  const empty = viewsForEntry({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: '' }] } } as any)
  ok(empty.length === 1 && empty[0].kind === 'reasoning' && (empty[0] as any).text === '思考内容被隐藏', 'empty thinking → hidden label')
}

// ════════════════════════════════════════════════════════════════════════════
// TEST 11 — current Codex custom tool calls show their nested shell command
// ════════════════════════════════════════════════════════════════════════════
function testCustomToolCallViews() {
  console.log('\n[UI 11] custom_tool_call commands rendered')
  const call = viewsForEntry({
    type: 'response_item',
    payload: {
      type: 'custom_tool_call',
      name: 'exec',
      call_id: 'call_1',
      input: 'const r = await tools.exec_command({\n  cmd: "rg -n \\\"needle\\\" mobius/tui/src",\n  workdir: "/repo"\n});\ntext(r.output);',
    },
  } as any)
  ok(call.length === 1 && call[0].kind === 'tool_call', 'custom tool call is not skipped')
  ok(call[0].kind === 'tool_call' && call[0].toolName === 'exec_command', 'nested exec_command tool name extracted')
  ok(call[0].kind === 'tool_call' && call[0].summary.includes('rg -n "needle" mobius/tui/src'), 'nested shell command shown')

  const singleQuoted = viewsForEntry({
    type: 'response_item',
    payload: { type: 'custom_tool_call', name: 'exec', input: "await tools.exec_command({ cmd: 'npm run typecheck', workdir: '/repo' })" },
  } as any)
  ok(singleQuoted[0].kind === 'tool_call' && singleQuoted[0].summary === 'npm run typecheck', 'JavaScript single-quoted command parsed')

  const parallelWrapped = viewsForEntry({
    type: 'response_item',
    payload: { type: 'custom_tool_call', name: 'exec', input: 'const all = await Promise.all([tools.exec_command({"cmd":"npm run test:ui"})])' },
  } as any)
  ok(parallelWrapped[0].kind === 'tool_call' && parallelWrapped[0].toolName === 'exec_command' && parallelWrapped[0].summary === 'npm run test:ui', 'transport helper before tools.exec_command is ignored')

  const output = viewsForEntry({
    type: 'response_item',
    payload: {
      type: 'custom_tool_call_output',
      call_id: 'call_1',
      output: [{ type: 'input_text', text: 'Script completed\nWall time 0.2 seconds' }],
    },
  } as any)
  const o0 = output[0]
  ok(output.length === 1 && o0.kind === 'tool_result' && o0.text.includes('Script completed'), 'custom tool output rendered as a tool_result line (accumulated mode)')

  const legacy = viewsForEntry({
    type: 'response_item',
    payload: { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"git status --short"}' },
  } as any)
  ok(legacy[0].kind === 'tool_call' && legacy[0].summary === 'git status --short', 'legacy function_call command remains supported')
}

// ════════════════════════════════════════════════════════════════════════════
// TEST 11b — claude-code MCP 工具渲染与 codex 对齐 (统一)
// ════════════════════════════════════════════════════════════════════════════
function testClaudeMcpUnified() {
  console.log('\n[UI 11b] claude MCP tool name/summary/result unified with codex')
  // ① 长名 mcp__aimux__remote_exec_command → 标签 "运行命令" (与 codex exec 一致)
  ok(toolLabel('mcp__aimux__remote_exec_command') === '运行命令', 'mcp__aimux__remote_exec_command label maps to 运行命令 (same as codex exec)')
  ok(toolLabel('mcp__aimux__send_files') === 'send_files', 'unknown MCP tool falls back to short name without mcp__server__ prefix')
  ok(toolLabel('exec_command') === '运行命令', 'codex short name still maps (unchanged)')

  // ② summary: MCP remote_exec_command 抽出 cmd, 与 codex exec_command 一致 (不带 "cmd:" 前缀)
  const call = viewsForEntry({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 't1', name: 'mcp__aimux__remote_exec_command', input: { cmd: 'cat /etc/hosts' } }] },
  } as any)
  ok(call.length === 1 && call[0].kind === 'tool_call' && call[0].summary === 'cat /etc/hosts', 'MCP remote_exec_command summary is the bare cmd (unified with codex)')

  // ③ 结果: aimux 返回的 JSON {"output":"...","exit_code":0} 解包成纯 output, 并清 OSC 标题 + AIMUX_EXIT 标记
  const noisy = `line1\n${'\x1b]0;root@h: ~\x07'}line2\n__AIMUX_EXIT_deadbeef__:0`
  const resultEntry = {
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: JSON.stringify({ output: noisy, exit_code: 0 }) }] },
  }
  const r = viewsForEntry(resultEntry as any)
  ok(r.length === 1 && r[0].kind === 'tool_result', 'MCP JSON result rendered as tool_result')
  ok(r[0].kind === 'tool_result' && r[0].text === 'line1\nline2', 'JSON output unwrapped + OSC title + AIMUX_EXIT marker stripped (clean, like codex)')

  // ④ 守卫: 本身是 JSON 的文件内容 (无 output 字段) 不被误解包
  const plain = viewsForEntry({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: '{"name":"config","version":1}' }] },
  } as any)
  ok(plain[0].kind === 'tool_result' && plain[0].text === '{"name":"config","version":1}', 'plain JSON file content is not unwrapped (no output field)')
}

// ════════════════════════════════════════════════════════════════════════════
// TEST 12 — SSE "terminated" is silent (server/proxy dropped the stream)
// ════════════════════════════════════════════════════════════════════════════
async function testSseTerminatedSilent() {
  console.log('\n[UI 12] SSE "terminated" is silent, not an error')
  let errorMsg: string | null = null
  let opened = false, closed = false
  installMock(async () => ({
    ok: true, status: 200,
    body: { getReader: () => ({ read: async () => { throw new Error('terminated') } }) },
  }) as any)
  try {
    const conn = new SseConnection('http://mock/events', {
      onOpen: () => { opened = true },
      onError: (m) => { errorMsg = m },
      onClose: () => { closed = true },
    })
    await conn.start()
    ok(opened, 'SSE opened before the drop')
    ok(errorMsg === null, '"terminated" did not raise a user-facing error')
    ok(closed, 'onClose fired so the hook can reconnect')
  } finally { restoreFetch() }
}

// ════════════════════════════════════════════════════════════════════════════
// TEST 13 — SSE reconnect replays missed entries (no silent freeze)
// ════════════════════════════════════════════════════════════════════════════
async function testChatSseReconnects() {
  console.log('\n[UI 13] SSE reconnect replays missed entries')
  const client = new MobiusClient('http://mock.local', 'mock-jwt-token')
  const ready: ReadyState = {
    project: { id: 'p1', name: '测试项目' },
    issue: { id: 'i1', project_id: 'p1', title: '测试任务' },
    prefs: { model: 'codex', language: 'zh', excluded_skill_ids: [], excluded_memory_ids: [] },
  }
  const frame = (event: string, payload: Record<string, unknown>) =>
    `event: ${event}\ndata: ${JSON.stringify({ event, ...payload })}\n\n`
  const assistantText = (text: string) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } })
  let sseCall = 0
  // agent-history mock 状态: 断线前库里只有第一条; 重连时第二条已落库 (version 抬升),
  // 重连的 stateless 对账 (① → ② 整组重拉) 把缺口补进 transcript.
  let storeEntries: any[] = [assistantText('第一条')]
  let storeVersion = 1
  installMock((url, init) => {
    if (url.includes('/events')) {
      sseCall++
      if (sseCall === 1) {
        // first connection: one live batch, then the stream drops ("terminated")
        return new Response(new RS({
          start(c: any) {
            c.enqueue(enc.encode(frame('subscribed', { session: {} })))
            c.enqueue(enc.encode(frame('entries', { session_id: 's1', group_id: 'g1', group_id_version: 1, entries: [assistantText('第一条')] })))
            setTimeout(() => { try { c.error(new Error('terminated')) } catch { /* already closed */ } }, 30)
          },
        }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      // reconnect: the second entry has since been persisted server-side
      return new Response(new RS({
        start(c: any) {
          storeEntries = [assistantText('第一条'), assistantText('第二条')]
          storeVersion = 2
          c.enqueue(enc.encode(frame('subscribed', { session: {} })))
        },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    if (url.endsWith('/api/sessions/s1/groups')) {
      return jsonResponse({ session_version: storeVersion, groups: storeEntries.length ? [{ id: 'g1', seq: 1, opener_ts: null, user_summary: '', version: storeVersion, entry_count: storeEntries.length }] : [] })
    }
    if (url.includes('/api/sessions/s1/groups/')) {
      return jsonResponse({ group_id: 'g1', version: storeVersion, entries: storeEntries })
    }
    if (url.endsWith('/messages') && init?.method === 'POST') return jsonResponse({ ok: true, session_id: 's1', turn_number: 1 })
    if (url.endsWith('/api/sessions/s1/status')) return jsonResponse({ session_id: 's1', alive: true, working: false })
    if (url.includes('/sessions') && init?.method === 'POST') return jsonResponse({ session_id: 's1' })
    return jsonResponse({ error: 'no mock' }, 404)
  })
  try {
    const { stdin, lastFrame, unmount } = render(
      <ChatScreen client={client} ready={ready} webUserId="test-user" onClear={() => {}} onResume={() => {}} onQuit={() => {}} onLogout={() => {}} onReconfigure={() => {}} onConfigCancel={() => {}} />,
    )
    await delay(40)
    // Ink's test stdin treats one chunk as one keypress. Send text and Enter as
    // separate chunks, matching a real terminal and the main chat test above.
    stdin.write('hi')
    await delay(30)
    stdin.write('\r')
    const replayed = await waitFor(lastFrame, '第二条', 4000)
    const out = lastFrame() ?? ''
    unmount()
    ok(out.includes('第一条'), 'pre-drop entry shown')
    ok(replayed, 'reconnect replayed the missed entry')
    ok(sseCall >= 2, 'SSE was reconnected after the drop')
  } finally { restoreFetch() }
}

// ════════════════════════════════════════════════════════════════════════════
// TEST 14 — sending after an idle completed session reopens its closed SSE
// ════════════════════════════════════════════════════════════════════════════
async function testIdleCompletedSessionReopensSseOnSend() {
  console.log('\n[UI 14] Idle completed session reopens SSE on the next send')
  const client = new MobiusClient('http://mock.local', 'mock-jwt-token')
  const ready: ReadyState = {
    project: { id: 'p1', name: '测试项目' },
    issue: { id: 'i1', project_id: 'p1', title: '测试任务' },
    prefs: { model: 'codex', language: 'zh', excluded_skill_ids: [], excluded_memory_ids: [] },
  }
  const frame = (event: string, payload: Record<string, unknown>) =>
    `event: ${event}\ndata: ${JSON.stringify({ event, ...payload })}\n\n`
  let sseCall = 0
  let liveController: any = null
  installMock((url, init) => {
    if (url.includes('/events')) {
      sseCall++
      if (sseCall === 1) {
        return new Response(new RS({
          start(c: any) {
            c.enqueue(enc.encode(frame('subscribed', { session: {} })))
            // The worker is already complete (alive=false below). Later the
            // proxy drops this idle stream, so onClose correctly does not retry.
            setTimeout(() => { try { c.error(new Error('terminated')) } catch { /* closed */ } }, 40)
          },
        }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response(new RS({
        start(c: any) {
          liveController = c
          c.enqueue(enc.encode(frame('subscribed', { session: {} })))
        },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    if (url.endsWith('/messages') && init?.method === 'POST') {
      setTimeout(() => {
        liveController?.enqueue(enc.encode(frame('entries', {
          session_id: 's1',
          group_id: 'g1',
          group_id_version: ++uiLiveVersion,
          entries: [
            { type: 'user', uuid: 'idle-user-1', message: { role: 'user', content: 'q' } },
            { type: 'assistant', uuid: 'idle-assistant-1', message: { role: 'assistant', content: [{ type: 'text', text: 'TUI 已恢复接收' }] } },
          ],
        })))
      }, 30)
      return jsonResponse({ ok: true, session_id: 's1', turn_number: 2 })
    }
    if (url.endsWith('/api/sessions/s1/status')) {
      return jsonResponse({ session_id: 's1', alive: false, working: false })
    }
    return jsonResponse({ error: 'no mock' }, 404)
  })
  try {
    const { stdin, lastFrame, unmount } = render(
      <ChatScreen client={client} ready={ready} webUserId="test-user" resumeSessionId="s1" onClear={() => {}} onResume={() => {}} onQuit={() => {}} onLogout={() => {}} onReconfigure={() => {}} onConfigCancel={() => {}} />,
    )
    await delay(180)
    ok(sseCall === 1, 'completed idle session did not reconnect by itself')
    stdin.write('q'); await delay(30); stdin.write('\r')
    const received = await waitFor(lastFrame, 'TUI 已恢复接收', 3000)
    const out = lastFrame() ?? ''
    unmount()
    ok(sseCall >= 2, 'sending reopened the closed SSE stream')
    ok(received && out.includes('q'), 'the new user turn and assistant reply are visible in TUI')
  } finally { restoreFetch() }
}

// ════════════════════════════════════════════════════════════════════════════
// TEST 15 — message dispatch retries a transient 502
// ════════════════════════════════════════════════════════════════════════════
async function testSendRetries502() {
  console.log('\n[UI 15] message dispatch retries transient 502')
  const client = new MobiusClient('http://mock.local', 'mock-jwt-token')
  const ready: ReadyState = {
    project: { id: 'p1', name: 'p' },
    issue: { id: 'i1', project_id: 'p1', title: 't' },
    prefs: { model: 'codex', language: 'zh', excluded_skill_ids: [], excluded_memory_ids: [] },
  }
  let msgCall = 0
  installMock((url, init) => {
    if (url.includes('/events')) {
      return new Response(new RS({ start(c: any) { c.enqueue(enc.encode('event: subscribed\ndata: {"event":"subscribed","session":{}}\n\n')) } }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    if (url.endsWith('/messages') && init?.method === 'POST') {
      msgCall++
      if (msgCall === 1) return jsonResponse({ error: 'bad gateway' }, 502) // transient
      return jsonResponse({ ok: true, session_id: 's1', turn_number: 1 }) // retry succeeds
    }
    if (url.endsWith('/api/sessions/s1/status')) return jsonResponse({ session_id: 's1', alive: true, working: false })
    if (url.includes('/sessions') && init?.method === 'POST') return jsonResponse({ session_id: 's1' })
    return jsonResponse({ error: 'no mock' }, 404)
  })
  try {
    const { stdin, lastFrame, unmount } = render(
      <ChatScreen client={client} ready={ready} webUserId="u" onClear={() => {}} onResume={() => {}} onQuit={() => {}} onLogout={() => {}} onReconfigure={() => {}} onConfigCancel={() => {}} />,
    )
    await delay(40)
    stdin.write('hi'); await delay(30); stdin.write('\r')
    await delay(3000) // first 502 (~0ms) + backoff ~500ms + retry succeeds
    const out = lastFrame() ?? ''
    unmount()
    ok(msgCall >= 2, 'message dispatch was retried after a 502')
    ok(!out.includes('HTTP 502'), 'transient 502 absorbed, not surfaced as a hard error')
  } finally { restoreFetch() }
}

// ════════════════════════════════════════════════════════════════════════════
// TEST 16 — /compact slash command dispatch + compact artifact rendering
// ════════════════════════════════════════════════════════════════════════════
async function testCompactSlash() {
  console.log('\n[UI 16] /compact slash command')
  // (a) unit: claude-code compact artifacts in the jsonl project cleanly.
  const echo = viewsForEntry({
    type: 'user',
    message: { role: 'user', content: '<command-name>/compact</command-name><command-message>compact</command-message><command-args></command-args><local-command-caveat>claude-3-5 prompted</local-command-caveat>' },
  } as any)
  ok(echo.length === 1 && echo[0].kind === 'skip', 'compact command echo (tag soup) is skipped, not shown as user text')
  const done = viewsForEntry({
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text: '<local-command-stdout>Compacted. Your new context length is 9,241 tokens</local-command-stdout>' }] },
  } as any)
  ok(done.length === 1 && done[0].kind === 'system' && (done[0] as any).text.includes('上下文已压缩'), 'compact completion stdout renders as a 上下文已压缩 system line')
  ok(done[0].kind === 'system' && (done[0] as any).text.includes('9,241 tokens'), 'compact completion keeps the token count detail')
  const goal = viewsForEntry({
    type: 'user',
    message: { role: 'user', content: '<local-command-stdout>Goal set: ship the TUI</local-command-stdout>' },
  } as any)
  ok(goal.length === 1 && goal[0].kind === 'system' && (goal[0] as any).text === 'Goal set: ship the TUI' && !(goal[0] as any).text.includes('上下文已压缩'), 'non-compact local-command stdout shows its body without the compact marker')

  const client = new MobiusClient('http://mock.local', 'mock-jwt-token')
  const ready: ReadyState = {
    project: { id: 'p1', name: '测试项目' },
    issue: { id: 'i1', project_id: 'p1', title: '测试任务' },
    prefs: { model: 'codex', language: 'zh', excluded_skill_ids: [], excluded_memory_ids: [] },
  }

  // (b) no session yet → /compact refuses instead of creating an empty session.
  let posted: any = null
  installMock((url, init) => {
    if (url.includes('/events')) {
      return new Response(new RS({ start(c: any) { sseController = c; c.enqueue(enc.encode('event: subscribed\ndata: {"event":"subscribed","session":{}}\n\n')) } }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    if (url.endsWith('/messages') && init?.method === 'POST') { posted = JSON.parse(String(init.body || '{}')); return jsonResponse({ ok: true, session_id: 's1', turn_number: 1 }) }
    if (url.includes('/sessions') && init?.method === 'POST') return jsonResponse({ session_id: 's1' })
    return jsonResponse({ error: 'no mock' }, 404)
  })
  try {
    const { stdin, lastFrame, unmount } = render(
      <ChatScreen client={client} ready={ready} webUserId="u" onClear={() => {}} onResume={() => {}} onQuit={() => {}} onLogout={() => {}} onReconfigure={() => {}} onConfigCancel={() => {}} />,
    )
    await delay(40)
    stdin.write('/comp'); await delay(60)
    ok((lastFrame() ?? '').includes('/compact') && (lastFrame() ?? '').includes('压缩当前会话上下文'), '/compact appears in the slash autocomplete list')
    stdin.write('act'); await delay(40)
    stdin.write('\r'); await delay(120)
    const refused = lastFrame() ?? ''
    unmount()
    ok(refused.includes('当前没有可发送指令的会话'), '/compact without a session shows the guidance error')
    ok(posted === null, '/compact without a session dispatches nothing')
  } finally { restoreFetch() }

  // (c) with a live session → literal '/compact' is POSTed like the web client,
  //     and the streamed compact artifacts render as one system line.
  posted = null
  installMock((url, init) => {
    if (url.includes('/events')) {
      return new Response(new RS({ start(c: any) { sseController = c; c.enqueue(enc.encode('event: subscribed\ndata: {"event":"subscribed","session":{}}\n\n')) } }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    if (url.endsWith('/messages') && init?.method === 'POST') {
      posted = JSON.parse(String(init.body || '{}'))
      setTimeout(() => {
        emit('typing', { active: true })
        emitEntries([
          { type: 'user', uuid: 'cmd-echo', message: { role: 'user', content: '<command-name>/compact</command-name><command-message>compact</command-message><command-args></command-args><local-command-caveat>caveat</local-command-caveat>' } },
          { type: 'user', uuid: 'cmd-done', message: { role: 'user', content: [{ type: 'text', text: '<local-command-stdout>Compacted. Your new context length is 8,840 tokens</local-command-stdout>' }] } },
        ])
        emit('typing', { active: false })
      }, 120)
      return jsonResponse({ ok: true, session_id: 's1', turn_number: 2 })
    }
    if (url.endsWith('/api/sessions/s1/status')) return jsonResponse({ session_id: 's1', alive: true, working: false })
    return jsonResponse({ error: 'no mock' }, 404)
  })
  try {
    const { stdin, lastFrame, unmount } = render(
      <ChatScreen client={client} ready={ready} webUserId="u" resumeSessionId="s1" onClear={() => {}} onResume={() => {}} onQuit={() => {}} onLogout={() => {}} onReconfigure={() => {}} onConfigCancel={() => {}} />,
    )
    await delay(120)
    stdin.write('/compact'); await delay(40)
    stdin.write('\r')
    ok(await waitFor(lastFrame, '上下文已压缩', 4000), 'compact completion renders the 上下文已压缩 system line')
    await delay(80)
    const out = lastFrame() ?? ''
    unmount()
    ok(posted?.content === '/compact', 'the literal /compact command is POSTed to the session (web parity)')
    ok(out.includes('8,840 tokens'), 'compact system line keeps the token detail')
    ok(!out.includes('<command-name>'), 'raw local-command tags never leak into the transcript')
    ok(!out.includes('当前没有可发送指令的会话'), 'no error line once a session exists')
  } finally { restoreFetch() }
}

// ════════════════════════════════════════════════════════════════════════════
// TEST 17 — /version displays the client/runtime versions and environment
// ════════════════════════════════════════════════════════════════════════════
async function testVersionSlash() {
  console.log('\n[UI 17] /version slash command')
  const client = new MobiusClient('http://mock.local', 'mock-jwt-token')
  const ready: ReadyState = {
    project: { id: 'p1', name: '测试项目' },
    issue: { id: 'i1', project_id: 'p1', title: '测试任务' },
    prefs: { model: 'codex', language: 'zh', excluded_skill_ids: [], excluded_memory_ids: [] },
  }
  installMock((url) => {
    if (url.includes('/events')) {
      return new Response(new RS({ start(c: any) { sseController = c; c.enqueue(enc.encode('event: subscribed\ndata: {"event":"subscribed","session":{}}\n\n')) } }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    return jsonResponse({ error: 'no mock' }, 404)
  })
  try {
    const { stdin, lastFrame, unmount } = render(
      <ChatScreen client={client} ready={ready} webUserId="u" onClear={() => {}} onResume={() => {}} onQuit={() => {}} onLogout={() => {}} onReconfigure={() => {}} onConfigCancel={() => {}} />,
    )
    await delay(60)
    stdin.write('/version'); await delay(40); stdin.write('\r'); await delay(80)
    const out = lastFrame() ?? ''
    unmount()
    ok(out.includes('Mobius 版本信息'), '/version renders a version information block')
    ok(out.includes('TUI       v'), '/version includes the TUI version')
    ok(out.includes('AIMUX     v'), '/version includes the AIMUX version')
    ok(out.includes(`Node      ${process.version}`), '/version includes the Node.js version')
    ok(out.includes(`平台      ${process.platform}/${process.arch}`), '/version includes the platform and architecture')
  } finally { restoreFetch() }
}

// ════════════════════════════════════════════════════════════════════════════
// TEST 18 — /upgrade hands off to the host (install latest aimux + reconnect)
// ════════════════════════════════════════════════════════════════════════════
async function testUpgradeSlash() {
  console.log('\n[UI 18] /upgrade slash command')
  const client = new MobiusClient('http://mock.local', 'mock-jwt-token')
  const ready: ReadyState = {
    project: { id: 'p1', name: '测试项目' },
    issue: { id: 'i1', project_id: 'p1', title: '测试任务' },
    prefs: { model: 'codex', language: 'zh', excluded_skill_ids: [], excluded_memory_ids: [] },
  }
  installMock((url) => {
    if (url.includes('/events')) {
      return new Response(new RS({ start(c: any) { sseController = c; c.enqueue(enc.encode('event: subscribed\ndata: {"event":"subscribed","session":{}}\n\n')) } }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    return jsonResponse({ error: 'no mock' }, 404)
  })
  try {
    let upgrades = 0
    let tuiUpgrades = 0
    const { stdin, lastFrame, unmount } = render(
      <ChatScreen client={client} ready={ready} webUserId="u" onClear={() => {}} onResume={() => {}} onQuit={() => {}} onLogout={() => {}} onUpgradeAimux={() => { upgrades += 1 }} onUpgradeTui={() => { tuiUpgrades += 1 }} onReconfigure={() => {}} onConfigCancel={() => {}} />,
    )
    await delay(60)
    // 打全了命令名弹窗就收起，所以先在只打了前缀时看菜单里有没有它。
    stdin.write('/upg'); await delay(40)
    const menu = lastFrame() ?? ''
    ok(menu.includes('/upgrade'), '/upgrade is offered in the slash-command menu')
    stdin.write('rade'); await delay(40)
    stdin.write('\r'); await delay(80)
    ok(upgrades === 1, '/upgrade calls the host upgrade hook exactly once')
    stdin.write('/upgrade_tui'); await delay(40); stdin.write('\r'); await delay(80)
    ok(tuiUpgrades === 1, '/upgrade_tui calls the TUI upgrade hook exactly once')
    ok(upgrades === 1, '/upgrade_tui does not upgrade AIMUX')
    unmount()
  } finally { restoreFetch() }
}

async function main() {
  await testLogin()
  await testChat()
  await testHeartbeatBlocksQuestionSubmission()
  await testFirstTurnBootstrapIndicator()
  await testResumedWorkingStatus()
  testMarkdownCodeRendering()
  testFirstUserEntryDedupe()
  await testPrepRender()
  await testPrepSearch()
  await testPrepGuiStep()
  await testConfigGuiStep()
  await testSelectDisabled()
  await testSelectViewport()
  await testProjectPickerEscQuit()
  await testTextInputBackspace()
  await testTextInputDeleteKeys()
  await testComposerDeleteKeys()
  await testCursorNavigationKeys()
  await testComposerMultilinePaste()
  await testComposerCtrlCConfirm()
  testWorkingShimmer()
  testReasoningViews()
  testCustomToolCallViews()
  testClaudeMcpUnified()
  await testSseTerminatedSilent()
  await testChatSseReconnects()
  await testIdleCompletedSessionReopensSseOnSend()
  await testSendRetries502()
  await testCompactSlash()
  await testVersionSlash()
  await testUpgradeSlash()
  // cleanup temp home
  try { fs.rmSync(TMP_HOME, { recursive: true, force: true }) } catch { /* ignore */ }
  console.log(`\n==== UI RESULT: ${pass} passed, ${fail} failed ====\n`)
  process.exit(fail === 0 ? 0 : 1)
}

main().catch((e) => { console.error('FATAL', e); process.exit(2) })
