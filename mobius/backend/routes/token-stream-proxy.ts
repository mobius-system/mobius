/**
 * token-stream-proxy.ts — /api/token_stream → 本机 token-proxy (server.ts) 反向代理.
 *
 * token-proxy 是独立 pm2 进程 (mobius-system-tokenproxy), 持有 token 环形缓冲.
 * 但拓展前端跑在用户浏览器里 (可能远程访问), 直连 127.0.0.1:TOKEN_PROXY_PORT 不通,
 * 所以拓展只请求主后端同源的 /api/token_stream, 由这里反代到本机 token-proxy.
 *
 * 这是主项目为"数字雨"拓展做的联合修改 (mobius-extension SKILL §4): /api/token_stream 是
 * 一条通用、只读、与拓展名无关的 token 流端点, matrix-rain 只是它的一个渲染者.
 * 拓展的实时 SSE 流必须走它, 因为拓展 handler 跑在 30s 超时的 worker_thread 里, 无法维持
 * 长连接 (见 matrix-rain/backend/extension_backend_handler.js 注释).
 *
 * 鉴权: 桶里是完整的模型正文与推理, 不是"无敏感信息的字符片段", 因此端点不再公开.
 *   - 必须登录 (EventSource 不能带 header, 所以走 authOrQuery: Authorization 头或 ?token=)
 *   - ?session=<id> 必须是自己的会话 (管理员放行), 访客会话一律 403 (访客走 /api/ext/guest_session/token_stream)
 *   - 不带 session 时: 普通用户看自己名下所有会话, 管理员看除访客私有桶外的全部
 *   - 每次请求由这里签发 30s 的 stream grant, token-proxy 只认 grant
 * SSE 透传: pipe + 保留上游 X-Accel-Buffering:no, 与 sessions.ts 一致避免 nginx 缓冲.
 */
import express from 'express'
import http from 'http'
import jwt from 'jsonwebtoken'
import { JWT_SECRET, TOKEN_PROXY_HOST, TOKEN_PROXY_PORT } from '../config'
import { authOrQuery } from '../middleware/auth'
import { Sessions } from '../repositories/sessions'
import { ExtensionGuestRepo } from '../repositories/extension-guest'

const router = express.Router()

/* Mint the short-lived grant that tells token-proxy which buckets this caller may read. */
function streamGrantFor(user: any, session: string): Record<string, unknown> {
  if (session) return { typ: 'token_stream', uid: user.id, scope: 'session', session }
  // 管理员保留"全站数字雨"; 普通用户只看自己的会话
  // Admins keep the site-wide rain; ordinary users only see their own sessions
  return { typ: 'token_stream', uid: user.id, scope: user.role === 'admin' ? 'all' : 'own' }
}

router.get('/', authOrQuery, (req: express.Request, res: express.Response) => {
  const user = (req as any).user as { id: string; role?: string } | undefined
  if (!user) {
    res.status(401).json({ error: 'No token' })
    return
  }
  const session = typeof req.query.session === 'string' ? req.query.session.trim() : ''
  if (session) {
    // 访客会话的流只属于访客自己, 不走这个端点
    // Guest streams belong to the guest alone and never go through this endpoint
    if (ExtensionGuestRepo.findAgentBySessionId(session)) {
      res.status(403).json({ error: '访客会话的 token 流请使用 /api/ext/guest_session/token_stream' })
      return
    }
    const owned = Sessions.findByIdForUser(session, user.id)
    if (!owned && user.role !== 'admin') {
      res.status(403).json({ error: '无权查看该会话的 token 流' })
      return
    }
  }
  // 透传 query (如 ?poll=1) 给 token-proxy, 但绝不把 ?token= 带到上游
  // Forward the query (e.g. ?poll=1) upstream, but never leak ?token= to the proxy
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(req.query)) {
    if (key === 'token') continue
    if (typeof value === 'string') params.set(key, value)
  }
  const qs = params.toString() ? `?${params.toString()}` : ''
  proxyTokenStream(req, res, qs, undefined, streamGrantFor(user, session))
})

export function proxyTokenStream(
  req: express.Request,
  res: express.Response,
  qs: string,
  guestSession?: string,
  grant?: Record<string, unknown>,
): void {
  const headers: Record<string, string> = { Accept: String(req.headers.accept || 'text/event-stream') }
  if (grant) {
    headers['x-mobius-stream-grant'] = jwt.sign(grant, JWT_SECRET, { expiresIn: '30s' })
  } else if (guestSession) {
    headers['x-mobius-guest-stream'] = jwt.sign({ typ: 'guest_token_stream', session: guestSession }, JWT_SECRET, { expiresIn: '30s' })
  }
  const upstreamReq = http.request(
    {
      hostname: TOKEN_PROXY_HOST,
      port: TOKEN_PROXY_PORT,
      path: `/token_stream${qs}`,
      method: 'GET',
      headers,
    },
    (upstreamRes) => {
      // 逐字透传上游状态码与响应头 (含 content-type: text/event-stream, X-Accel-Buffering:no).
      // 不设 content-length: 上游是 chunked SSE, 主后端 res 也是流式, 由 Node 自动 chunked.
      res.writeHead(upstreamRes.statusCode || 200, upstreamRes.headers)
      upstreamRes.pipe(res)
    },
  )
  upstreamReq.on('error', (e) => {
    if (!res.headersSent) {
      res.status(502).json({ error: 'token-proxy unreachable', detail: e?.message || String(e) })
    } else {
      try { res.end() } catch { /* already ended */ }
    }
  })
  // 客户端断开时中止上游连接, 避免僵尸 SSE.
  res.on('close', () => { upstreamReq.destroy() })
  upstreamReq.end()
}

export { router }
