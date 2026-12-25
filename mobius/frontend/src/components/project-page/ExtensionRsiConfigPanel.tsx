import { useEffect, useState } from 'react'
import { api } from '../../store'

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <div className="text-[length:var(--fs-md)] font-medium" style={{ color: 'var(--text-secondary)' }}>{label}</div>
      {children}
      {hint && <div className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>{hint}</div>}
    </div>
  )
}

const inputCls = 'w-full h-9 px-3 rounded-lg text-[length:var(--fs-md)] focus:outline-none'
const inputStyle = { background: 'var(--input-bg)', border: '1px solid var(--input-border)', color: 'var(--text-primary)' }

interface RsiConfig {
  enable: boolean
  rsi_issue: string
  rsi_session: string
  rsi_progress_yaml: string
  leading_prompt: string
  max_feedback_a_guest_per_day: number
}

// 服务端返回 → 表单状态; 留空的 rsi_progress_yaml 由后端回落默认模板, 这里原样展示
// Server payload → form state; a blank rsi_progress_yaml falls back to the default template server-side
function fromServer(c: any): RsiConfig {
  return {
    enable: !!c?.enable,
    rsi_issue: c?.rsi_issue || '',
    rsi_session: c?.rsi_session || '',
    rsi_progress_yaml: c?.rsi_progress_yaml || '',
    leading_prompt: c?.leading_prompt || '',
    max_feedback_a_guest_per_day: Number.isFinite(Number(c?.max_feedback_a_guest_per_day)) ? Number(c.max_feedback_a_guest_per_day) : 5,
  }
}

const EMPTY_CONFIG: RsiConfig = {
  enable: false, rsi_issue: '', rsi_session: '', rsi_progress_yaml: '', leading_prompt: '', max_feedback_a_guest_per_day: 5,
}

interface RsiIssueOption {
  id: string
  title: string
  status?: string
}

interface RsiSessionOption {
  session_id: string
  name: string
  issue_id?: string
  model?: string
}

export function ExtensionRsiConfigPanel({ projectId }: { projectId: string }) {
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [canEdit, setCanEdit] = useState(false)
  const [config, setConfig] = useState<RsiConfig | null>(null)
  const [issues, setIssues] = useState<RsiIssueOption[]>([])
  const [sessions, setSessions] = useState<RsiSessionOption[]>([])
  const [sessionsLoading, setSessionsLoading] = useState(false)
  const [err, setErr] = useState('')
  const [okMsg, setOkMsg] = useState('')

  useEffect(() => {
    let active = true
    setLoading(true); setErr('')
    api(`/api/projects/${projectId}/extension-rsi-config`).then((r: any) => {
      if (!active) return
      setConfig(fromServer(r?.config))
      setCanEdit(!!r?.can_edit)
      setIssues(Array.isArray(r?.issues) ? r.issues : [])
      setSessions(Array.isArray(r?.sessions) ? r.sessions : [])
    }).catch((e: any) => {
      if (active) setErr(e?.message || '读取 RSI 配置失败')
    }).finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [projectId])

  const selectedIssue = config?.rsi_issue || ''
  useEffect(() => {
    if (!selectedIssue) { setSessions([]); return }
    let active = true
    setSessionsLoading(true)
    api(`/api/issues/${encodeURIComponent(selectedIssue)}/sessions`).then((arr: any) => {
      if (!active) return
      const list = Array.isArray(arr) ? arr : []
      setSessions(list.map((s: any) => ({
        session_id: String(s.session_id || ''),
        name: String(s.name || ''),
        issue_id: s.issue_id ? String(s.issue_id) : undefined,
        model: s.model ? String(s.model) : undefined,
      })))
    }).catch(() => { if (active) setSessions([]) })
    .finally(() => { if (active) setSessionsLoading(false) })
    return () => { active = false }
  }, [selectedIssue])

  const patch = (p: Partial<RsiConfig>) => {
    setOkMsg('')
    setConfig((c) => ({ ...(c || EMPTY_CONFIG), ...p }))
  }

  const save = async () => {
    if (!config) return
    setSaving(true); setErr(''); setOkMsg('')
    try {
      const r: any = await api(`/api/projects/${projectId}/extension-rsi-config`, {
        method: 'PATCH', body: JSON.stringify({ config }),
      })
      if (r?.error) throw new Error(r.error)
      setConfig(fromServer(r?.config))
      setOkMsg('已保存')
    } catch (e: any) {
      setErr(e?.message || '保存失败')
    } finally { setSaving(false) }
  }

  if (loading) return <div className="p-4 text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>加载 RSI 配置…</div>
  if (!config) return <div className="p-4 text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>{err || '暂无 RSI 配置'}</div>
  const disabled = !canEdit || saving
  const sessionMissing = !!config.rsi_session && !sessions.some(s => s.session_id === config.rsi_session)

  return (
    <div className="p-3 w-full space-y-4">
      {!canEdit && (
        <div className="rounded-lg border px-3 py-2 text-[length:var(--fs-md)]"
          style={{ borderColor: 'var(--border-color)', background: 'rgba(255,255,255,0.03)', color: 'var(--text-secondary)' }}>
          仅项目所有者/开发者可以修改 RSI 配置；当前为只读。
        </div>
      )}
      <div className="rounded-lg border p-3 space-y-4" style={{ borderColor: 'var(--border-color)', background: 'var(--bg-secondary)' }}>
        <div className="text-[length:var(--fs-lg)] font-semibold" style={{ color: 'var(--text-primary)' }}>RSI 配置</div>
        <Field label="rsi.enable" hint="选择是否启用 RSI">
          <select disabled={disabled} value={config.enable ? 'true' : 'false'}
            onChange={(e) => patch({ enable: e.target.value === 'true' })} className={inputCls} style={inputStyle}>
            <option value="false">禁用 (false)</option>
            <option value="true">启用 (true)</option>
          </select>
        </Field>
        <Field label="rsi.rsi_issue" hint="选择一个当前拓展项目的 Issue">
          <select disabled={disabled} value={config.rsi_issue}
            onChange={(e) => patch({ rsi_issue: e.target.value, rsi_session: '' })} className={inputCls} style={inputStyle}>
            <option value="">未选择</option>
            {issues.map((issue) => <option key={issue.id} value={issue.id}>{issue.title || issue.id} ({issue.id})</option>)}
            {config.rsi_issue && !issues.some(issue => issue.id === config.rsi_issue) && <option value={config.rsi_issue}>{config.rsi_issue}</option>}
          </select>
        </Field>
        <Field label="rsi.rsi_session" hint={selectedIssue ? '选择 rsi_issue 下的一个 Session' : '请先选择 rsi.rsi_issue'} >
          <select disabled={disabled || !selectedIssue || sessionsLoading} value={config.rsi_session}
            onChange={(e) => patch({ rsi_session: e.target.value })} className={inputCls} style={inputStyle}>
            <option value="">{sessionsLoading ? '加载中…' : '未选择'}</option>
            {sessions.map((session) => (
              <option key={session.session_id} value={session.session_id}>
                {(session.name || session.session_id)}{session.model ? ` · ${session.model}` : ''}
              </option>
            ))}
            {sessionMissing && <option value={config.rsi_session}>{config.rsi_session}</option>}
          </select>
        </Field>
        <Field label="rsi.rsi_progress_yaml" hint="管理员 Agent 维护的处理进度文件（Research Graph YAML）；拓展页 RSI 面板右侧每 60 秒读取并渲染。支持 {{extensionDataRoot}} / {{extensionName}} 占位符，须位于拓展数据目录内">
          <input disabled={disabled} type="text" value={config.rsi_progress_yaml || ''}
            onChange={(e) => patch({ rsi_progress_yaml: e.target.value })}
            placeholder="{{extensionDataRoot}}/Guests/{{extensionName}}/Progress.yaml"
            className={inputCls} style={inputStyle} />
        </Field>
        <Field label="rsi.leading_prompt" hint="RSI 引导提示词（字符串）">
          <textarea disabled={disabled} rows={4} value={config.leading_prompt || ''}
            onChange={(e) => patch({ leading_prompt: e.target.value })}
            className="w-full px-3 py-2 rounded-lg text-[length:var(--fs-md)] focus:outline-none" style={inputStyle} />
        </Field>
        <Field label="rsi.max_feedback_a_guest_per_day" hint="每天每个 guest 只能反馈的次数上限，默认 5">
          <input disabled={disabled} type="number" min={0} step={1} value={config.max_feedback_a_guest_per_day ?? 5}
            onChange={(e) => patch({ max_feedback_a_guest_per_day: Number(e.target.value) })} className={inputCls} style={inputStyle} />
        </Field>
      </div>

      {err && <div className="text-[length:var(--fs-md)]" style={{ color: '#f87171' }}>{err}</div>}
      {okMsg && <div className="text-[length:var(--fs-md)]" style={{ color: '#34d399' }}>{okMsg}</div>}
      <div>
        <button type="button" disabled={disabled} onClick={() => void save()}
          className="h-9 px-4 rounded-xl text-[length:var(--fs-lg)] btn-primary disabled:opacity-50">
          {saving ? '保存中…' : '保存 RSI 配置'}
        </button>
      </div>
    </div>
  )
}
