import { randomBytes, createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { once } from 'node:events'

export async function startExternalLogin(server: string, manual: boolean, onCode: (code: string) => void, onExpire: () => void) {
  const state = randomBytes(32).toString('base64url')
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const url = new URL(`${server.replace(/\/+$/, '')}/api/auth/external/start`)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1')) throw new Error('MedBuddy 登录需要 HTTPS')
  url.search = new URLSearchParams({ client: 'tui', state, code_challenge: challenge }).toString()
  const listener = manual ? null : createServer((request, response) => {
    const callback = new URL(request.url || '/', 'http://127.0.0.1')
    const code = callback.searchParams.get('code')
    const valid = request.method === 'GET' && callback.pathname === '/callback' && callback.searchParams.get('state') === state && code && /^[A-Za-z0-9_-]{43}$/.test(code)
    response.writeHead(valid ? 200 : 400, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' })
    response.end(valid ? '已收到授权，请返回 Mobius 终端查看登录结果。' : '无效的回调')
    if (valid) { close(); onCode(code) }
  })
  const timer = setTimeout(() => { close(); onExpire() }, 10 * 60_000)
  timer.unref()
  function close() { clearTimeout(timer); listener?.close() }
  if (listener) {
    try {
      listener.listen(0, '127.0.0.1')
      await once(listener, 'listening')
      const address = listener.address()
      if (!address || typeof address === 'string') throw new Error('无法启动登录回调')
      url.searchParams.set('redirect_uri', `http://127.0.0.1:${address.port}/callback`)
    } catch (error) { close(); throw error }
  } else url.searchParams.set('mode', 'manual')
  return { url: url.href, state, verifier, manual, close }
}

export function openLoginBrowser(url: string, onError: () => void) {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'rundll32.exe' : 'xdg-open'
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url]
  const child = spawn(command, args, { stdio: 'ignore' })
  child.once('error', onError)
  child.once('exit', code => { if (code !== 0) onError() })
}
