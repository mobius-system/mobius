/**
 * token-proxy/server.ts — 黑客帝国数字雨 · 流式中转代理 (独立 pm2 进程).
 *
 * 在 claude code / codex 与真实模型 API 之间充当流式中转层:
 *   cc/codex (用 .withproxy 变体配置, base_url 指向本进程)
 *     ──POST /v1/messages 或 /responses──►  本进程 (Bearer mpx1.<编码>)
 *     ──解码还原真实 BASE_URL + AUTH_TOKEN + model + session/agent (见 encoding.ts)
 *     ──fetch 真实上游, 请求体边收边转、响应体流式逐块回传 (绝不整体缓冲)
 *     ──旁路解析响应里的正文(text)与推理(thinking/reasoning)两类增量
 *
 * 缓存结构 (按 session 分桶, 每桶 16 个「完整请求」):
 *   sessionId -> { agent, last_activity, reqs: [req1..req16] }
 *   req = { id, model, cat_content, cat_reason, started_at, last_activity }
 *   一个「完整请求」= 一次响应从流开始到流结束 (message_stop / response.completed /
 *   [DONE] / 断开) 的完整累积, 正文与推理分开累积到 cat_content / cat_reason.
 *   GC: 每次一个请求结束(flush)时, 删除 last_activity 早于 1 小时的整桶.
 *
 * /token_stream:
 *   - SSE live tail (默认): 连上先推 snapshot(buckets 完整请求), 之后逐 delta 推 token(实时雨滴).
 *   - ?only_latest=1: 只推订阅建立之后的新 token, 不发送历史 snapshot.
 *   - ?poll=1 返回 JSON 快照; ?session=<id> 过滤单会话.
 *   供主后端 /api/token_stream 反代 → matrix-rain 拓展消费.
 *
 * 鉴权: /token_stream 不是公开端点. 每个请求必须带主后端签发的短期 stream grant
 * (x-mobius-stream-grant, 30s), grant 决定可见范围:
 *   - guest_token_stream {session}  只看这一个访客会话 (旧头 x-mobius-guest-stream 仍兼容)
 *   - token_stream {uid, scope:'session', session}  只看自己点名的那一个会话
 *   - token_stream {uid, scope:'own'}               看自己名下所有会话
 *   - token_stream {uid, scope:'all'}               管理员: 除访客私有桶外的全部
 * 没有 grant 一律 401; 访客私有桶 (privateStream) 永远只对访客自己的 grant 开放.
 * Auth: /token_stream is not public. Every request must carry a short-lived grant
 * minted by the main backend; no grant means 401, and guest buckets stay private.
 *
 * 监听 127.0.0.1:MOBIUS_TOKEN_PROXY_PORT; docker 模式下额外监听沙箱网关 IP 供容器内 agent 回连.
 * 启动方式见 ecosystem.config.js 的 mobius-system-tokenproxy.
 */
import express from 'express'
import { randomUUID } from 'crypto'
import jwt from 'jsonwebtoken'
import { JWT_SECRET } from '../config'
import { db } from '../../db'
import { ExtensionGuestRepo } from '../repositories/extension-guest'
import { recordAgentTokenUsage } from '../services/extension-guest-billing'
import { decodeProxyToken, resolveUpstream, type UpstreamInfo } from './encoding'
import { MANAGED_GRANT_PREFIX, managedModelBody, resolveManagedGrant } from './managed-grants'

const PORT = parseInt(process.env.MOBIUS_TOKEN_PROXY_PORT || '45630', 10)
const HOST = process.env.MOBIUS_TOKEN_PROXY_HOST || '127.0.0.1'

// ── 缓存: session 分桶, 每桶 16 个完整请求 ─────────────────────────────────
const BUCKET_MAX_REQS = 16
const GC_IDLE_MS = 3_600_000 // 1 小时

interface CompleteRequest {
  id: string
  model: string
  cat_content: string // 正文累积
  cat_reason: string // 推理/思考累积
  started_at: number
  last_activity: number
}

interface AgentBucket {
  privateStream: boolean
  agent: string | null
  last_activity: number
  reqs: CompleteRequest[]
}

// key = sessionId (mobius 执行会话); agent 作为桶元数据.
const buckets = new Map<string, AgentBucket>()

function ensureBucket(sessionId: string, agent: string | null, now: number): AgentBucket {
  let b = buckets.get(sessionId)
  if (!b) {
    let privateStream = true
    try { privateStream = !!ExtensionGuestRepo.findAgentBySessionId(sessionId) } catch { /* fail closed */ }
    b = { agent, last_activity: now, reqs: [], privateStream }
    buckets.set(sessionId, b)
  }
  if (agent != null) b.agent = agent
  b.last_activity = now
  return b
}

// GC: 清理 last_activity 早于 1 小时的整桶. 每次一个请求结束(flush)时调用.
function gc(now: number): void {
  const cutoff = now - GC_IDLE_MS
  for (const [key, b] of buckets) {
    if (b.last_activity < cutoff) buckets.delete(key)
  }
}

function flushRequest(bucket: AgentBucket, req: CompleteRequest, now: number): void {
  req.last_activity = now
  bucket.reqs.push(req)
  while (bucket.reqs.length > BUCKET_MAX_REQS) bucket.reqs.shift()
  bucket.last_activity = now
  gc(now)
}

// ── 实时订阅 (逐 delta 推送, 不入缓存) ─────────────────────────────────────
// 缓存存完整请求; 数字雨实时渲染仍需逐 delta 的雨滴, 走这条实时推送.
interface LiveTokenMessage {
  seq: number
  session: string
  agent: string | null
  model: string
  kind: 'content' | 'reason'
  text: string
  ts: number
}

type Subscriber = (msg: LiveTokenMessage) => void
const subscribers = new Set<Subscriber>()
let nextDeltaSequence = 0

function pushDelta(sessionId: string, agent: string | null, model: string, kind: 'content' | 'reason', text: string): void {
  if (!text) return
  const msg: LiveTokenMessage = {
    seq: ++nextDeltaSequence,
    session: sessionId,
    agent,
    model,
    kind,
    text,
    ts: Date.now(),
  }
  for (const sub of subscribers) {
    try { sub(msg) } catch { /* 单个订阅者异常不影响其他 */ }
  }
}

// ── SSE 流式解析器 (双协议, 正文/推理分路累积) ─────────────────────────────
// Anthropic: content_block_delta (delta.type=text_delta→text / thinking_delta→thinking),
//            message_stop 结束.
// OpenAI   : response.output_text.delta (delta=正文) / response.reasoning_text.delta (delta=推理),
//            response.completed 结束. 通用 [DONE] 也视为结束.
interface StreamAcc {
  cat_content: string
  cat_reason: string
  ended: boolean
  usage_in: number
  usage_out: number
}

class SseStreamParser {
  private buf = ''
  constructor(
    private readonly acc: StreamAcc,
    private readonly onDelta?: (kind: 'content' | 'reason', text: string) => void,
  ) {}

  feed(chunk: Uint8Array | Buffer): void {
    this.buf += Buffer.from(chunk).toString('utf8')
    let idx: number
    while ((idx = this.buf.indexOf('\n\n')) >= 0) {
      const raw = this.buf.slice(0, idx)
      this.buf = this.buf.slice(idx + 2)
      this.handleEvent(raw)
    }
  }

  private emit(kind: 'content' | 'reason', text: string): void {
    if (!text) return
    if (kind === 'content') this.acc.cat_content += text
    else this.acc.cat_reason += text
    this.onDelta?.(kind, text)
  }

  private handleEvent(raw: string): void {
    const dataLines: string[] = []
    for (const line of raw.split('\n')) {
      if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
    }
    if (dataLines.length === 0) return
    const dataStr = dataLines.join('\n')
    if (dataStr === '[DONE]') { this.acc.ended = true; return }
    if (!dataStr.trim()) return
    let obj: any
    try { obj = JSON.parse(dataStr) } catch { return }

    const type = typeof obj?.type === 'string' ? obj.type : ''
    const delta = obj?.delta || {}

    // 捕获 usage: Anthropic message_start/message_delta 与 OpenAI response.completed
    // Usage capture: Anthropic message_start/message_delta and OpenAI response.completed
    try {
      const u = obj?.message?.usage || obj?.usage || obj?.response?.usage || null
      if (u && typeof u === 'object') {
        const inT = Number(u.input_tokens ?? u.prompt_tokens ?? 0) || 0
        const cacheCreate = Number(u.cache_creation_input_tokens ?? 0) || 0
        const cacheRead = Number(u.cache_read_input_tokens ?? 0) || 0
        const outT = Number(u.output_tokens ?? u.completion_tokens ?? 0) || 0
        if (inT + cacheCreate + cacheRead > 0) this.acc.usage_in = Math.max(this.acc.usage_in, inT + cacheCreate + cacheRead)
        if (outT > 0) this.acc.usage_out = Math.max(this.acc.usage_out, outT)
      }
    } catch { /* best-effort */ }

    // 结束信号: Anthropic message_stop / OpenAI response.completed.
    if (type === 'message_stop' || type === 'response.completed') { this.acc.ended = true; return }

    // Anthropic: content_block_delta, delta.type 区分 text_delta / thinking_delta.
    if (type === 'content_block_delta') {
      const dt = delta?.type
      if (dt === 'thinking_delta' && typeof delta.thinking === 'string') {
        this.emit('reason', delta.thinking)
      } else if (dt === 'text_delta' && typeof delta.text === 'string') {
        this.emit('content', delta.text)
      } else if (typeof delta.text === 'string') {
        // 兼容无 delta.type 的变体.
        this.emit('content', delta.text)
      }
      return
    }

    // OpenAI: response.output_text.delta / response.reasoning_text.delta, delta 为字符串.
    if (type === 'response.output_text.delta' && typeof obj.delta === 'string') {
      this.emit('content', obj.delta)
      return
    }
    if (type === 'response.reasoning_text.delta' && typeof obj.delta === 'string') {
      this.emit('reason', obj.delta)
      return
    }

    // 兼容少数把 text 放在 delta.text / delta.content 的变体.
    const legacy = typeof delta.text === 'string' ? delta.text
      : (typeof delta.content === 'string' ? delta.content : null)
    if (legacy) this.emit('content', legacy)
  }
}

// ── HTTP 转发 ───────────────────────────────────────────────────────────────
const REQ_DROP_HEADERS = new Set([
  'authorization', 'x-api-key', 'host', 'content-length', 'connection', 'accept-encoding',
])
const RESP_DROP_HEADERS = new Set([
  'content-encoding', 'content-length', 'transfer-encoding', 'connection',
])

async function relay(req: express.Request, res: express.Response): Promise<void> {
  // 1) 解码代理 token → 真实上游 + session/agent.
  const authHeader = req.headers['authorization'] || ''
  const xApiKey = req.headers['x-api-key']
  const rawToken = (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
    ? authHeader.slice(7)
    : (typeof xApiKey === 'string' ? xApiKey : ''))
  const managed = rawToken.startsWith(MANAGED_GRANT_PREFIX)
  let up: UpstreamInfo | null
  try {
    up = managed ? resolveManagedGrant(rawToken, req.path) : resolveUpstream(decodeProxyToken(rawToken))
  } catch (e: any) {
    res.status(401).json({ error: 'invalid proxy token', detail: e?.message || String(e) })
    return
  }
  if (!up?.authToken) {
    res.status(401).json({ error: 'proxy token missing upstream auth' })
    return
  }

  const managedBody = managed ? managedModelBody(req.body, up.model) : null
  if (managed && !managedBody) {
    res.status(403).json({ error: 'model not allowed for this session' })
    return
  }

  // 2) 组装上游请求头: 透传 anthropic-version/beta/user-agent 等, 替换鉴权.
  const upstreamHeaders: Record<string, string> = {}
  for (const [k, v] of Object.entries(req.headers)) {
    if (REQ_DROP_HEADERS.has(k.toLowerCase())) continue
    if (managed && !['content-type', 'anthropic-version', 'anthropic-beta', 'accept'].includes(k.toLowerCase())) continue
    if (Array.isArray(v)) upstreamHeaders[k] = v.join(', ')
    else if (typeof v === 'string') upstreamHeaders[k] = v
  }
  upstreamHeaders['authorization'] = `Bearer ${up.authToken}`

  const upstreamUrl = up.baseUrl + req.path

  // 3) fetch 上游, 请求体边收边转. 客户端真断开才 abort, 避免连接+推理 token 空烧.
  // Stream the request body straight through; abort upstream only on real client disconnects.
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD'
  const ac = new AbortController()
  const onClientGone = () => { try { ac.abort() } catch { /* noop */ } }
  // req 的 'close' 在 Node 18 表示"请求体已读完"而不是断开, 用它会在上传完成瞬间掐断上游.
  // IncomingMessage 'close' means the body was consumed (not a disconnect), so never use it here.
  req.on('aborted', onClientGone)
  const onResClose = () => { if (!res.writableEnded) onClientGone() }
  res.on('close', onResClose)
  let resp: Response
  try {
    // duplex:'half' 是 undici 对流式请求体的硬性要求 (Node 18+), 不是多余选项
    // duplex:'half' is mandatory for a streaming request body on Node 18+
    const upstreamInit: any = {
      method: req.method,
      headers: upstreamHeaders,
      signal: ac.signal,
    }
    if (managed) {
      upstreamInit.body = managedBody
      upstreamInit.redirect = 'error'
    } else if (hasBody) { upstreamInit.body = req; upstreamInit.duplex = 'half' }
    resp = await fetch(upstreamUrl, upstreamInit)
  } catch (e: any) {
    req.off('aborted', onClientGone)
    res.off('close', onResClose)
    res.status(502).json({ error: 'upstream fetch failed', detail: e?.message || String(e) })
    return
  }

  // 5) 透传响应头 + 流式回传 body, 旁路累积完整请求.
  const respHeaders: Record<string, string> = {}
  for (const [k, v] of resp.headers.entries()) {
    if (RESP_DROP_HEADERS.has(k.toLowerCase())) continue
    respHeaders[k] = v
  }
  res.writeHead(resp.status, respHeaders)

  const ct = (resp.headers.get('content-type') || '').toLowerCase()
  const isSse = ct.includes('text/event-stream')

  const sessionId = up.sessionId || 'unknown'
  const agent = up.agent ?? null
  const model = up.model || 'unknown'
  const now = Date.now()
  const bucket = ensureBucket(sessionId, agent, now)
  const acc: StreamAcc = { cat_content: '', cat_reason: '', ended: false, usage_in: 0, usage_out: 0 }
  const reqEntry: CompleteRequest = {
    id: randomUUID(),
    model,
    cat_content: '',
    cat_reason: '',
    started_at: now,
    last_activity: now,
  }
  const parser = isSse
    ? new SseStreamParser(acc, (kind, text) => pushDelta(sessionId, agent, model, kind, text))
    : null

  try {
    if (!resp.body) {
      res.end()
    } else {
      const reader = resp.body.getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (value) {
            res.write(Buffer.from(value))
            if (parser) { parser.feed(value); bucket.last_activity = Date.now() }
          }
        }
      } finally {
        try { await reader.cancel() } catch { /* noop */ }
      }
    }
  } catch {
    // cc 提前断开 / 上游读取出错: 尽力结束响应, 不抛.
  } finally {
    req.off('aborted', onClientGone)
    res.off('close', onResClose)
  }
  try { res.end() } catch { /* already ended */ }

  // 6) 收口: 完整请求入桶 + GC.
  reqEntry.cat_content = acc.cat_content
  reqEntry.cat_reason = acc.cat_reason
  flushRequest(bucket, reqEntry, Date.now())
  if (sessionId && sessionId !== 'unknown' && (acc.usage_in > 0 || acc.usage_out > 0)) {
    void recordAgentTokenUsage({ sessionId, inputTokens: acc.usage_in, outputTokens: acc.usage_out, reportToGate: !managed })
      .catch((error: Error) => console.warn('[token-proxy] guest usage:', error.message))
  }
}

// ── Express app ─────────────────────────────────────────────────────────────
const app = express()
const parseManagedBody = express.json({ limit: '32mb' })
app.use((req, res, next) => {
  const authorization = req.headers.authorization || ''
  const key = req.headers['x-api-key']
  if (authorization.startsWith(`Bearer ${MANAGED_GRANT_PREFIX}`) || (typeof key === 'string' && key.startsWith(MANAGED_GRANT_PREFIX))) {
    return parseManagedBody(req, res, next)
  }
  next()
})
// relay 路径直接把 req 当流交给上游 (不解析 body), 不能挂 express.json.
// The relay hands req to upstream as a stream, so no body parser may be mounted here.
// Anthropic: /v1/messages[/count_tokens]; OpenAI/Codex: /responses (兼容 /v1/responses).
app.post('/v1/messages', (req, res) => { void relay(req, res) })
app.post('/v1/messages/count_tokens', (req, res) => { void relay(req, res) })
app.post('/responses', (req, res) => { void relay(req, res) })
app.post('/v1/responses', (req, res) => { void relay(req, res) })

app.get('/healthz', (_req, res) => {
  res.json({ ok: true, service: 'mobius-token-proxy', buckets: buckets.size, subscribers: subscribers.size, ts: Date.now() })
})

// ── stream grant: /token_stream 的唯一准入凭证 ──────────────────────────────
type StreamGrant =
  | { typ: 'guest_token_stream'; session: string }
  | { typ: 'token_stream'; uid: string; scope: 'session' | 'own' | 'all'; session?: string }

/* Read and verify the short-lived stream grant minted by the main backend. */
function readStreamGrant(req: express.Request): StreamGrant | null {
  const raw = String(req.headers['x-mobius-stream-grant'] || req.headers['x-mobius-guest-stream'] || '')
  if (!raw) return null
  try {
    const grant = jwt.verify(raw, JWT_SECRET) as any
    if (!grant || typeof grant === 'string') return null
    // 访客 grant: 只放行它点名的那一个会话
    // Guest grant: only the single session it names
    if (grant.typ === 'guest_token_stream') {
      return typeof grant.session === 'string' && grant.session
        ? { typ: 'guest_token_stream', session: grant.session }
        : null
    }
    if (grant.typ !== 'token_stream' || typeof grant.uid !== 'string' || !grant.uid) return null
    const scope = grant.scope === 'session' || grant.scope === 'all' ? grant.scope : 'own'
    const session = typeof grant.session === 'string' && grant.session ? grant.session : undefined
    if (scope === 'session' && !session) return null
    return { typ: 'token_stream', uid: grant.uid, scope, session }
  } catch {
    // 过期/签名不符/类型不认识一律当没有 grant
    // Expired, mis-signed or unknown grants all count as "no grant"
    return null
  }
}

/* Resolve the owning user id of one Mobius session, or null when it is unknown. */
function sessionOwner(sessionId: string): string | null {
  try {
    const row = db.prepare('SELECT user_id FROM sessions_v2 WHERE session_id = ?').get(sessionId) as { user_id?: string } | undefined
    return row?.user_id ? String(row.user_id) : null
  } catch {
    // 查不到就按"不属于任何人"处理, 失败即拒绝
    // Unknown sessions belong to nobody; fail closed
    return null
  }
}

/* Decide whether one grant may read one bucket; guest buckets stay guest-only. */
function grantAllows(grant: StreamGrant, sessionId: string, privateStream: boolean): boolean {
  if (grant.typ === 'guest_token_stream') return grant.session === sessionId
  // 访客私有桶永远不对普通/管理员 grant 开放
  // Guest buckets never open up to ordinary or admin grants
  if (privateStream) return false
  if (grant.scope === 'session') return grant.session === sessionId
  if (grant.scope === 'all') return true
  return sessionOwner(sessionId) === grant.uid
}

// /token_stream: SSE live tail (默认) 或 ?poll=1 JSON 快照. 支持 ?session=<id> 过滤.
// SSE 加 ?only_latest=1 时跳过历史 snapshot, 只接收订阅建立后的 token.
// 被主后端 /api/token_stream 反代; 必须带主后端签发的 stream grant, 无 grant 一律 401.
app.get('/token_stream', (req, res) => {
  const wantPoll = req.query.poll === '1' || req.query.poll === 'true'
  const session = typeof req.query.session === 'string' && req.query.session ? req.query.session : null
  const onlyLatest = Object.prototype.hasOwnProperty.call(req.query, 'only_latest')
  const grant = readStreamGrant(req)
  if (!grant) {
    res.status(401).json({ error: 'stream grant required' })
    return
  }

  const snapshot = (): any[] => {
    const list: any[] = []
    for (const [sid, b] of buckets) {
      if (session && sid !== session) continue
      if (!grantAllows(grant, sid, b.privateStream)) continue
      list.push({ session: sid, agent: b.agent, last_activity: b.last_activity, reqs: b.reqs.slice() })
    }
    return list
  }

  if (wantPoll) {
    res.json({ ok: true, buckets: snapshot(), ts: Date.now() })
    return
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  // Capture the boundary before registering the subscriber. The handler is
  // synchronous, so no delta can interleave between these two operations.
  const subscriptionStartSequence = nextDeltaSequence
  const sub: Subscriber = (msg) => {
    if (session && msg.session !== session) return
    const bucket = buckets.get(msg.session)
    if (!bucket || !grantAllows(grant, msg.session, bucket.privateStream)) return
    if (onlyLatest && msg.seq <= subscriptionStartSequence) return
    if (res.writableEnded || res.destroyed) return
    const { seq: _seq, ...payload } = msg
    res.write(`event: token\ndata: ${sseDataLine(payload)}\n\n`)
  }
  subscribers.add(sub)
  // Default subscribers receive the complete history snapshot; only_latest
  // starts empty and therefore shows exclusively text arriving afterwards.
  if (!onlyLatest) {
    res.write(`event: snapshot\ndata: ${sseDataLine({ buckets: snapshot() })}\n\n`)
  }
  const keepalive = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) res.write(': keepalive\n\n')
  }, 20000)
  const cleanup = () => {
    subscribers.delete(sub)
    clearInterval(keepalive)
  }
  req.on('close', cleanup)
  res.on('close', cleanup)
})

// SSE data 行里的换行必须转义成 `\ndata: ` 前缀, 否则帧会被拆碎.
function sseDataLine(payload: any): string {
  return JSON.stringify(payload).replace(/\r?\n/g, '\ndata: ')
}

app.all('*', (req, res) => {
  res.status(404).json({ error: 'not found', path: req.path })
})

app.listen(PORT, HOST, () => {
  console.log(`[token-proxy] listening on http://${HOST}:${PORT} (mobius 数字雨中转代理)`)
})

// docker 用户隔离: 沙箱容器经 mobius-sbx-net 网关 (172.28.0.1) 回连本代理.
// 127.0.0.1 不经网关, 容器内不可达, 因此加一个网关 IP 监听 (仅 docker 模式; 网络未建时
// 每 60s 重试, 失败不影响回环服务).
const SBX_GATEWAY = '172.28.0.1'
if (String(process.env.USER_ISOLATION_METHOD || '').trim() === 'docker') {
  const trySbxListen = () => {
    app.listen(PORT, SBX_GATEWAY, () => {
      console.log(`[token-proxy] sandbox gateway listening on http://${SBX_GATEWAY}:${PORT}`)
    }).once('error', (err: any) => {
      console.warn(`[token-proxy] sandbox gateway listen retry: ${err.message}`)
      setTimeout(trySbxListen, 60_000)
    })
  }
  trySbxListen()
}
