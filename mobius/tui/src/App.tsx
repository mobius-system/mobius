/**
 * App — top-level route machine.
 *
 *   login ──(success / auto-login)──▶ prep ──(preferences ready)──▶ chat
 *                                              chat ──/resume──▶ resume ──pick──▶ chat(resume)
 *                                              chat ──/clear───▶ chat (fresh, remounted)
 *
 * Auto-login: on startup, read ~/.mobius/login.json and validate the token via
 * GET /api/auth/me; on a stale token, re-login with the stored username/password
 * (matching the desktop electron flow). Otherwise show the login form.
 */
import React, { useEffect, useRef, useState } from 'react'
import { Box, Text } from 'ink'
import { MobiusClient, getMe, login, ApiError } from './api.js'
import { clearLogin, loadLogin, loginFromEnv, saveLogin, type LoginRecord } from './config.js'
import { LoginScreen } from './components/Login.js'
import { PrepScreen, type ReadyState } from './components/PrepScreen.js'
import { ChatScreen } from './components/Chat.js'
import type { ConfigResult } from './components/ConfigFlow.js'
import { ResumePicker } from './components/ResumePicker.js'
import { Screen } from './components/Screen.js'
import { startAimuxConnection, stopAimuxConnection, upgradeAimuxRuntime, type AimuxStatus } from './aimux.js'
import { AimuxStatusLine } from './components/AimuxStatus.js'
import { bufferUnclaimedInput, useStableInput } from './components/primitives.js'

import { upgradeTui, type TuiUpgradeStatus } from './upgrade-tui.js'

type Route = 'boot' | 'login' | 'prep' | 'chat' | 'resume'

export function App() {
  // Keep stdin raw mode alive across route transitions. Without a persistent
  // owner, Ink can briefly drop raw mode between an async picker unmount and
  // the next Chat/Select mount, making the first arrows or typed characters
  // appear ignored until a later key causes another render.
  useStableInput(bufferUnclaimedInput, { interactive: false })
  const [tuiUpgradeStatus, setTuiUpgradeStatus] = useState<TuiUpgradeStatus | undefined>()
  const [route, setRoute] = useState<Route>('boot')
  const [bootMsg, setBootMsg] = useState('初始化…')
  const [client, setClient] = useState<MobiusClient | null>(null)
  const [userId, setUserId] = useState<string | null>(null)
  const [prefill, setPrefill] = useState<{ server?: string; username?: string }>({})
  const [ready, setReady] = useState<ReadyState | null>(null)
  const [chatKey, setChatKey] = useState(0)
  const [resumeSessionId, setResumeSessionId] = useState<string | null>(null)
  // Mutating MobiusClient.token is enough for future requests, while this
  // revision also re-renders Chat so its token-dependent SSE effect reconnects.
  const [, setAuthRevision] = useState(0)
  const aimuxAuthGeneration = useRef(0)
  const [aimuxStatus, setAimuxStatus] = useState<AimuxStatus>({
    state: process.env.MOBIUS_TUI_DISABLE_AIMUX === '1' ? 'disabled' : 'stopped',
    phase: 'idle',
    detail: process.env.MOBIUS_TUI_DISABLE_AIMUX === '1' ? 'AIMUX 自动连接已关闭' : '登录后自动连接',
  })

  function bootAimux(rec: LoginRecord, activeClient: MobiusClient): void {
    // AIMUX installation/connection is deliberately backgrounded: the TUI can
    // continue into project preparation while a first-time pip install runs.
    const generation = ++aimuxAuthGeneration.current
    void startAimuxConnection({
      server: rec.server,
      token: rec.token,
      refreshToken: async () => {
        if (rec.method === 'nutshellai') return null
        const refreshed = await login(rec.server, rec.username, rec.password)
        if (generation !== aimuxAuthGeneration.current) return null
        const updated: LoginRecord = { ...rec, token: refreshed.token, user: refreshed.user }
        await saveLogin(updated)
        activeClient.setToken(refreshed.token)
        setUserId(refreshed.user.id)
        setAuthRevision(value => value + 1)
        return refreshed.token
      },
      onStatus: (status: AimuxStatus) => {
        setAimuxStatus(status)
        if (status.detail) setBootMsg(status.detail)
      },
    }).catch((e: any) => setBootMsg(`AIMUX 启动失败: ${e?.message ?? String(e)}`))
  }

  useEffect(() => () => { aimuxAuthGeneration.current += 1; void stopAimuxConnection() }, [])

  // ── bootstrap ──────────────────────────────────────────────────────────────
  useEffect(() => { (async () => {
    // Environment credentials win over the stored login: an unattended start
    // (container entrypoint, CI, a launcher that already knows the account)
    // must not be silently beaten by a stale login.json.
    const envLogin = loginFromEnv()
    if (envLogin) {
      setBootMsg('使用环境变量登录…')
      try {
        const r = await login(envLogin.server, envLogin.username, envLogin.password)
        const rec: LoginRecord = {
          server: envLogin.server,
          username: envLogin.username,
          password: envLogin.password,
          token: r.token,
          user: r.user,
        }
        await saveLogin(rec)
        const envClient = new MobiusClient(rec.server, rec.token)
        setUserId(r.user.id)
        setClient(envClient)
        setRoute('prep')
        bootAimux(rec, envClient)
        return
      } catch (e: any) {
        // Fall back to the stored login or the form; the user still gets to
        // see why the environment credentials did not work.
        setBootMsg(`环境变量登录失败: ${e?.message ?? String(e)}`)
      }
    }
    const rec = await loadLogin()
    if (!rec) { setRoute('login'); return }
    setPrefill({ server: rec.server, username: rec.username })
    const c = new MobiusClient(rec.server, rec.token)
    try {
      setBootMsg('校验登录态…')
      const me = await getMe(rec.server, rec.token)
      setUserId(me.id)
      setClient(c); setRoute('prep')
      bootAimux(rec, c)
    } catch {
      // token expired — try to re-login with stored creds
      if (rec.method === 'nutshellai') { setRoute('login'); return }
      try {
        setBootMsg('登录态已过期，重新登录…')
        const r = await login(rec.server, rec.username, rec.password)
        const updated: LoginRecord = { ...rec, token: r.token, user: r.user }
        await saveLogin(updated)
        const refreshedClient = new MobiusClient(rec.server, r.token)
        setUserId(r.user.id)
        setClient(refreshedClient)
        setRoute('prep')
        bootAimux(updated, refreshedClient)
        return
      } catch { /* fall through to login */ }
      setRoute('login')
    }
  })() }, [])

  // ── handlers ───────────────────────────────────────────────────────────────
  function onLoginSuccess(rec: LoginRecord) {
    const loggedInClient = new MobiusClient(rec.server, rec.token)
    setUserId(rec.user.id)
    setClient(loggedInClient)
    setRoute('prep')
    bootAimux(rec, loggedInClient)
  }

  function onPrepReady(st: ReadyState) {
    setReady(st)
    setResumeSessionId(null)
    setChatKey(k => k + 1)
    setRoute('chat')
  }

  function onClear() {
    if (process.env.MOBIUS_TUI_DEBUG) console.error('[route] clear')
    setResumeSessionId(null)
    setChatKey(k => k + 1) // remount Chat → fresh session on next send
  }

  function onResume() { if (process.env.MOBIUS_TUI_DEBUG) console.error('[route] resume'); setRoute('resume') }

  // /model (= /config) Esc-cancel: go back to the conversation. Remounting Chat
  // (rather than re-rendering it in place) is deliberate — toggling the config
  // flow off and on re-mounted the whole chat subtree, which left Ink's frame
  // blank in the harness. Remount via chatKey is the same path /clear and /resume
  // use; the live sessionId (if any) is carried as resumeSessionId so the
  // conversation is reconnected intact.
  function onConfigCancel(sessionId: string | null) {
    if (process.env.MOBIUS_TUI_DEBUG) console.error('[route] config-cancel', sessionId)
    setResumeSessionId(sessionId)
    setChatKey(k => k + 1)
    setRoute('chat')
  }

  // /model or /config: swap task+model (and optionally project for /config)
  // and start a brand-new session. App owns `ready`, so it folds the result in
  // and remounts Chat on the fresh session (resumeSessionId = the eagerly
  // created session).
  function onReconfigure(result: ConfigResult) {
    if (!ready || !client) return
    if (process.env.MOBIUS_TUI_DEBUG) console.error('[route] reconfigure', result.project?.id, result.issue.id, result.prefs.model, result.sessionId)
    setReady({ project: result.project || ready.project, issue: result.issue, prefs: result.prefs })
    setResumeSessionId(result.sessionId)
    setChatKey(k => k + 1)
    setRoute('chat')
  }

  function onResumed(sid: string) {
    setResumeSessionId(sid)
    setChatKey(k => k + 1)
    setRoute('chat')
  }

  function onQuit() {
    void stopAimuxConnection().finally(() => process.exit(0))
  }

  async function onLogout() {
    aimuxAuthGeneration.current += 1
    if (process.env.MOBIUS_TUI_DEBUG) console.error('[route] logout')
    try {
      await clearLogin()
      await stopAimuxConnection()
    } finally {
      setClient(null)
      setUserId(null)
      setReady(null)
      setResumeSessionId(null)
      setAimuxStatus({ state: 'stopped', phase: 'idle', detail: '登录后自动连接' })
      setRoute('login')
    }
  }

  // ── render ─────────────────────────────────────────────────────────────────
  // The chat screen already pins itself to the terminal height, so render it
  // bare — a <Screen> wrapper would clip its transcript in short terminals and
  // in the non-TTY test harness. Every other route (login, the project/issue/
  // session pickers) renders inside <Screen> so each frame is pinned to the
  // terminal height and transitions stay free of stale-frame residue. See
  // components/Screen.tsx.
  if (route === 'chat' && ready && client) {
    return (
      <ChatScreen
        key={chatKey}
        client={client}
        ready={ready}
        webUserId={ready.project.created_by || userId || ready.issue.created_by || ''}
        resumeSessionId={resumeSessionId}
        onClear={onClear}
        onResume={onResume}
        onQuit={onQuit}
        onLogout={() => { void onLogout() }}
        onUpgradeAimux={() => { void upgradeAimuxRuntime() }}
        onUpgradeTui={() => { void upgradeTui(setTuiUpgradeStatus) }}
        tuiUpgradeStatus={tuiUpgradeStatus}
        onReconfigure={onReconfigure}
        onConfigCancel={onConfigCancel}
        aimuxStatus={aimuxStatus}
      />
    )
  }
  let node: React.ReactNode
  if (route === 'boot') {
    node = <Box paddingX={2} paddingY={1}><Text color="cyan">{bootMsg}</Text></Box>
  } else if (route === 'login' || !client) {
    node = <LoginScreen onSuccess={onLoginSuccess} initialServer={prefill.server} initialUsername={prefill.username} />
  } else if (route === 'resume' && ready) {
    node = <Box flexDirection="column"><AimuxStatusLine status={aimuxStatus} compact /><ResumePicker client={client} project={ready.project} onPick={onResumed} onBack={() => setRoute('chat')} /></Box>
  } else {
    node = <Box flexDirection="column"><AimuxStatusLine status={aimuxStatus} compact /><PrepScreen client={client} onReady={onPrepReady} onQuit={onQuit} /></Box>
  }
  return <Screen>{node}</Screen>
}
