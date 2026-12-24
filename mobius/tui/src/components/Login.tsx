/**
 * Login screen.
 *
 * Mirrors the desktop electron login form (desktop/src/login.ts): collect
 * server URL + username + optional password, POST /api/auth/login, persist the
 * result to ~/.mobius/login.json. Password is only required when the server's
 * /api/auth/config reports password_required=true (Mobius defaults to
 * passwordless).
 */
import React, { useEffect, useRef, useState } from 'react'
import { Box, Text } from 'ink'
import { TextInput, useStableInput } from './primitives.js'
import { exchangeExternalLogin, getAuthConfig, login, ApiError } from '../api.js'
import { openLoginBrowser, resolveDirectoryLogin, startExternalLogin } from '../external-login.js'
import { saveLogin, type LoginRecord } from '../config.js'

const DEFAULT_SERVER = ''

export function LoginScreen({ onSuccess, onError, initialServer = DEFAULT_SERVER, initialUsername = '' }: {
  onSuccess: (rec: LoginRecord) => void
  onError?: (msg: string) => void
  initialServer?: string
  initialUsername?: string
}) {
  const [server, setServer] = useState(initialServer)
  const [username, setUsername] = useState(initialUsername)
  const [password, setPassword] = useState('')
  const [pwdRequired, setPwdRequired] = useState<boolean | null>(null)
  const [focus, setFocus] = useState(0) // 0 server, 1 user, 2 password
  const [direct, setDirect] = useState(!!initialServer)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [nutshellAi, setNutshellAi] = useState(false)
  const [attempt, setAttempt] = useState<Awaited<ReturnType<typeof startExternalLogin>> | null>(null)
  const [code, setCode] = useState('')
  const activeAttempt = useRef(0)

  useEffect(() => {
    let current = true
    setNutshellAi(false)
    if (!server.trim()) { setPwdRequired(null); return }
    getAuthConfig(server).then(config => {
      if (!current) return
      setPwdRequired(!!config.password_required)
      setNutshellAi(config.external_login_provider === 'nutshellai')
    }).catch(() => { if (current) setPwdRequired(false) })
    return () => { current = false }
  }, [server])

  useEffect(() => () => attempt?.close(), [attempt])
  useEffect(() => () => { activeAttempt.current++ }, [])

  async function start(maybeManual = !!process.env.SSH_CONNECTION || !!process.env.SSH_TTY, target: string | null = direct ? server.trim() : null) {
    const generation = ++activeAttempt.current
    setError(null); setCode(''); setAttempt(null); setBusy(true)
    let flow: Awaited<ReturnType<typeof startExternalLogin>>
    try {
      flow = await startExternalLogin(target, maybeManual, received => {
        if (generation === activeAttempt.current) void complete(received, flow, target)
      }, () => {
        if (generation === activeAttempt.current) { setAttempt(null); setError('登录请求已超时，请重试') }
      })
      if (generation !== activeAttempt.current) { flow.close(); return }
      setAttempt(flow)
      if (!flow.manual) openLoginBrowser(flow.url, () => {
        if (generation === activeAttempt.current) void start(true, target)
      })
    } catch (err) {
      if (generation === activeAttempt.current) setError(err instanceof Error ? err.message : '无法发起 NutshellAI 登录')
    } finally { if (generation === activeAttempt.current) setBusy(false) }
  }

  async function complete(received: string, flow: NonNullable<typeof attempt>, target = direct ? server.trim() : null) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(received)) { setError('请输入网页显示的登录码'); return }
    activeAttempt.current++
    flow.close(); setAttempt(null); setBusy(true); setError(null)
    try {
      const selected = target === null ? await resolveDirectoryLogin(received, flow.state, flow.verifier) : { server: target, serverId: undefined }
      const result = await exchangeExternalLogin(selected.server, received, flow.state, flow.verifier, selected.serverId)
      if (!result.user.username) throw new Error('登录响应缺少用户名，请返回 NutshellAI 认证页后重试')
      const rec: LoginRecord = { server: selected.server.replace(/\/+$/, ''), username: result.user.username, method: 'nutshellai', token: result.token, user: result.user }
      await saveLogin(rec)
      onSuccess(rec)
    } catch (err) { setError(err instanceof Error ? err.message : 'NutshellAI 登录失败') }
    finally { setBusy(false) }
  }

  useStableInput((input, key) => {
    if (attempt && !attempt.manual && key.escape) { activeAttempt.current++; attempt.close(); setAttempt(null) }
    else if (attempt && !attempt.manual && input === 'm') void start(true)
    else if (!attempt && !busy && !direct && key.return) void start()
    else if (!attempt && !busy && !direct && (input === 'm' || key.tab)) setDirect(true)
    else if (!attempt && !busy && direct && key.escape) { setDirect(false); setFocus(0); setError(null) }
    else if (!attempt && !busy && nutshellAi && focus === 3 && key.return) void start()
    else if (!attempt && !busy && nutshellAi && focus === 3 && key.tab) setFocus(0)
    else return false
  })

  async function submit() {
    if (!server.trim()) { setError('请输入服务地址'); setFocus(0); return }
    if (!username.trim()) { setError('请输入用户名'); setFocus(1); return }
    setBusy(true); setError(null)
    try {
      const r = await login(server.trim(), username.trim(), password || undefined)
      const rec: LoginRecord = { server: server.trim().replace(/\/+$/, ''), username: username.trim(), password: password || undefined, token: r.token, user: r.user }
      await saveLogin(rec)
      onSuccess(rec)
    } catch (e: any) {
      const msg = e instanceof ApiError ? e.message : `登录失败: ${e?.message ?? String(e)}`
      setError(msg)
      onError?.(msg)
    } finally {
      setBusy(false)
    }
  }

  const fields = [
    { label: '服务地址', value: server, set: setServer, placeholder: 'https://your-mobius-server.example.com', mask: false },
    { label: '用户名', value: username, set: setUsername, placeholder: 'your-username', mask: false },
    { label: '密码', value: password, set: setPassword, placeholder: pwdRequired === false ? '（此服务器免密，留空即可）' : '••••', mask: true },
  ]

  return (
    <Box flexDirection="column" paddingX={2} paddingY={1}>
      <Text bold color="cyan">╭─ Mobius 登录 ─╮</Text>
      <Text color="gray">连接到 Mobius 服务并保存登录态到 ~/.mobius/login.json</Text>
      <Box marginTop={1} flexDirection="column">
        {!attempt && !direct && <>
          <Text color="cyan">使用 NutshellAI 登录 · 回车打开浏览器选择服务器</Text>
          <Text color="gray">按 m 或 Tab 手动连接</Text>
        </>}
        {!attempt && direct && fields.map((f, i) => (
          <Box key={i} flexDirection="column" marginBottom={1}>
            <Text color={focus === i ? 'cyan' : 'gray'}>{f.label}{focus === i ? ' ←' : ''}</Text>
            <TextInput
              value={f.value}
              onChange={f.set}
              focused={focus === i && !busy}
              mask={f.mask}
              placeholder={f.placeholder}
              onSubmit={() => {
                if (i < fields.length - 1) setFocus(i + 1)
                else submit()
              }}
              onTab={() => setFocus((i + 1) % (fields.length + Number(nutshellAi)))}
            />
          </Box>
        ))}
        {!attempt && direct && nutshellAi && <Text color={focus === 3 ? 'cyan' : 'gray'}>使用 NutshellAI 登录{focus === 3 ? ' ← 回车打开' : ''}</Text>}
        {attempt && <>
          <Text color="cyan">{attempt.url}</Text>
          <Text>请在浏览器完成短信验证；如果尚未设置用户名，请在 NutshellAI 认证页设置。</Text>
          {attempt.manual ? <>
            <Text>把网页显示的登录码粘贴到这里并回车。Esc 取消。</Text>
            <TextInput value={code} mask onChange={setCode} onEscape={() => { activeAttempt.current++; attempt.close(); setAttempt(null) }} onSubmit={() => void complete(code.trim(), attempt)} />
          </> : <Text>等待浏览器登录… 按 m 切换手动粘贴，Esc 取消。</Text>}
        </>}
      </Box>
      {error ? <Text color="red">⚠ {error}</Text> : null}
      {busy ? <Text color="yellow">登录中…</Text> : (
        !attempt && direct && <Text color="gray">回车提交 · Tab 切换字段 · Esc 返回浏览器登录</Text>
      )}
    </Box>
  )
}
