import { useState, useEffect, useId, useRef } from 'react'
import { CircleAlert, Eye, EyeOff, LoaderCircle, LockKeyhole, UserRound } from 'lucide-react'
import { useStore, api } from '../store'
import { MobiusLogo } from '../components/mobius-logo'
import { THEME_NAMES } from '../theme'
import './login.css'

function readSafeNextPath() {
  const raw = new URLSearchParams(window.location.search).get('next') || ''
  if (!raw) return ''
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return ''
  try {
    const url = new URL(raw, window.location.origin)
    if (url.origin !== window.location.origin) return ''
    return `${url.pathname}${url.search}${url.hash}`
  } catch {
    return ''
  }
}

export default function Login({ mode = 'page' }: { mode?: 'page' | 'embedded' }) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [err, setErr] = useState('')
  const [loading, setLoading] = useState(false)
  const [showPw, setShowPw] = useState(false)
  const [passwordRequired, setPasswordRequired] = useState(false)
  // 外部登录开启时显示"注册"按钮 (暂为 dummy). Shown when external login is on (dummy for now).
  const [registerEnabled, setRegisterEnabled] = useState(false)
  const [nutshellAi, setNutshellAi] = useState(false)
  const [externalLoginLabel, setExternalLoginLabel] = useState('使用 NutshellAI 登录或者注册')
  // 配置回来前不渲染任何登录入口, 免得先闪一下账户密码表单.
  // Render no login entry until the config arrives so the credential form never flashes first.
  const [configLoaded, setConfigLoaded] = useState(false)
  // 挂了 NutshellAI 时首屏只留两个按钮; 点【管理员登录】才展开账户密码表单.
  // With NutshellAI attached the first screen is two buttons; the credential form opens only after pressing admin login.
  const [adminMode, setAdminMode] = useState(false)
  const { setAuth, theme, backgroundFlowEnabled, branding } = useStore()
  const passwordId = useId()
  const usernameRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    // 公共登录配置不携带本地旧 token，避免受限账号的残留凭证挡住登录页渲染。
    // Fetch public login config without any stale local token so restricted accounts still see the login form.
    fetch('/api/auth/config', { cache: 'no-store' })
      .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json() })
      .then((r: { password_required?: boolean; register_enabled?: boolean; external_login_provider?: string; external_login_label?: string }) => {
        setPasswordRequired(!!r.password_required)
        setRegisterEnabled(!!r.register_enabled)
        setNutshellAi(r.external_login_provider === 'nutshellai')
        if (typeof r.external_login_label === 'string' && r.external_login_label.trim()) setExternalLoginLabel(r.external_login_label.trim())
      })
      .catch(() => { setPasswordRequired(false); setRegisterEnabled(false) })
      .finally(() => setConfigLoaded(true))
  }, [])

  useEffect(() => {
    const params = new URLSearchParams(window.location.hash.slice(1))
    const code = params.get('nutshellai_code')
    if (!code) return
    window.history.replaceState(null, '', window.location.pathname + window.location.search)
    const pending = sessionStorage.getItem('mobius-nutshellai-login')
    sessionStorage.removeItem('mobius-nutshellai-login')
    if (!pending) { setErr('登录请求已失效，请重试'); return }
    let login
    try { login = JSON.parse(pending) } catch { setErr('登录请求已失效，请重试'); return }
    if (!login || typeof login.state !== 'string' || typeof login.verifier !== 'string') return
    const { state, verifier, next } = login
    if (params.get('state') !== state) { setErr('登录请求不匹配，请重试'); return }
    setLoading(true)
    api('/api/auth/external/exchange', { method: 'POST', body: JSON.stringify({ code, state, code_verifier: verifier }) })
      .then(result => {
        setAuth(result.token, result.user)
        if (typeof next === 'string' && next.startsWith('/') && !next.startsWith('//') && !next.includes('\\')) window.location.assign(next)
      })
      .catch(error => setErr(error instanceof Error ? error.message : 'NutshellAI 登录失败'))
      .finally(() => setLoading(false))
  }, [setAuth])

  async function startNutshellAi() {
    setLoading(true)
    setErr('')
    const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    try {
      const state = encode(crypto.getRandomValues(new Uint8Array(32)))
      const verifier = encode(crypto.getRandomValues(new Uint8Array(32)))
      const challenge = encode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))))
      sessionStorage.setItem('mobius-nutshellai-login', JSON.stringify({ state, verifier, next: readSafeNextPath() }))
      window.location.assign(`/api/auth/external/start?${new URLSearchParams({ client: 'web', state, code_challenge: challenge })}`)
    } catch {
      setErr('无法发起 NutshellAI 登录，请使用 HTTPS 并重试')
      setLoading(false)
    }
  }

  // Apply theme to document
  useEffect(() => {
    if (mode !== 'page') return
    const root = document.documentElement
    root.classList.remove(...THEME_NAMES)
    root.classList.add(theme)
  }, [mode, theme])

  useEffect(() => {
    if (mode === 'page') document.documentElement.classList.toggle('mobius-bg-flow', backgroundFlowEnabled)
  }, [mode, backgroundFlowEnabled])

  const login = async () => {
    if (!username.trim()) { setErr('请输入账户名'); return }
    if (passwordRequired && !password) { setErr('请输入密码'); return }
    setLoading(true); setErr('')
    try {
      const body: Record<string, string> = { username: username.trim().toLowerCase() }
      if (passwordRequired) body.password = password
      const r = await api('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify(body),
      })
      setAuth(r.token, r.user)
      const nextPath = readSafeNextPath()
      if (nextPath) window.location.assign(nextPath)
    } catch (e) {
      const message = e instanceof Error ? e.message : ''
      setErr(message || (passwordRequired ? '账户名或密码错误' : '账户名错误'))
    } finally {
      setLoading(false)
    }
  }

  const brandName = branding.systemNameEn || branding.systemNameZh
  // 首屏双按钮态: NutshellAI 登录 + 管理员登录, 不展开账户密码表单.
  // Two-button first screen: NutshellAI login plus admin login, with the credential form collapsed.
  const twoChoice = nutshellAi && !adminMode
  const showForm = configLoaded && !twoChoice
  const alternateAvailable = configLoaded && (nutshellAi || registerEnabled)

  function openAdminLogin() {
    setAdminMode(true)
    setErr('')
    // 表单挂载后再把焦点交给账户框
    // Hand focus to the username box once the form has mounted
    requestAnimationFrame(() => usernameRef.current?.focus())
  }

  return (
    <div className={`mobius-login mobius-login--${mode}`}>
      <div className="mobius-login__inner">
        <header className="mobius-login__header">
          <div className="mobius-login__brand">
            {!branding.hideLogo && <MobiusLogo size={28} />}
            {brandName && <span>{brandName}</span>}
          </div>
        </header>

        <div className="mobius-login__intro">
          {mode === 'page' ? <h1>登录工作台</h1> : <h2>登录工作台</h2>}
        </div>

        <section className="mobius-login__panel" aria-label="登录方式">
          <form onSubmit={event => { event.preventDefault(); if (!loading) void login() }}>
            {showForm && (<>
              <label className="mobius-login__field">
                账户
                <span className="mobius-login__input">
                  <UserRound aria-hidden="true" />
                  <input ref={usernameRef} name="username" autoComplete="username" placeholder="输入账户" value={username}
                    required onChange={event => { setUsername(event.target.value); setErr('') }} />
                </span>
              </label>

              {passwordRequired && (
                <div className="mobius-login__field">
                  <label htmlFor={passwordId}>密码</label>
                  <div className="mobius-login__input">
                    <LockKeyhole aria-hidden="true" />
                    <input id={passwordId} name="password" type={showPw ? 'text' : 'password'}
                      autoComplete="current-password" placeholder="输入密码" value={password} required
                      onChange={event => { setPassword(event.target.value); setErr('') }} />
                    <button type="button" className="mobius-login__reveal" aria-label={showPw ? '隐藏密码' : '显示密码'}
                      onClick={() => setShowPw(!showPw)}>
                      {showPw ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
                    </button>
                  </div>
                </div>
              )}
            </>)}

            {err && <div className="mobius-login__error" role="alert"><CircleAlert aria-hidden="true" />{err}</div>}

            {showForm && (
              <button type="submit" className="mobius-login__action" disabled={loading}>
                {loading ? <><LoaderCircle className="mobius-login__spinner" aria-hidden="true" />登录中</> : '登录'}
              </button>
            )}

            {alternateAvailable && !twoChoice && <div className="mobius-login__divider" aria-hidden="true">或</div>}

            {alternateAvailable && (
              <button type="button" disabled={loading} className="mobius-login__action"
                onClick={nutshellAi ? startNutshellAi : () => setErr('普通用户请在外部系统注册后登录')}>
                {nutshellAi ? externalLoginLabel : '注册'}
              </button>
            )}

            {twoChoice && (
              <button type="button" disabled={loading} className="mobius-login__action mobius-login__action--secondary"
                onClick={openAdminLogin}>
                管理员登录
              </button>
            )}
          </form>
        </section>

      </div>
    </div>
  )
}
