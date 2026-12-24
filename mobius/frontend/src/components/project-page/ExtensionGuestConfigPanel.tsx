import { useEffect, useState } from 'react'
import { api, useStore } from '../../store'
import { SkillMemoryPicker, type PickItem } from '../global-create'
import { ToggleSwitch } from '../toggle-switch'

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
const contextFields = { skill: 'skill_ids', memory: 'memory_ids' } as const

export function ExtensionGuestConfigPanel({ projectId }: { projectId: string }) {
  const dark = useStore(state => state.theme) !== 'light'
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [available, setAvailable] = useState(true)
  const [reason, setReason] = useState('')
  const [canEdit, setCanEdit] = useState(false)
  const [config, setConfig] = useState<any>(null)
  const [adminModels, setAdminModels] = useState<any[]>([])
  const [trueGuestModels, setTrueGuestModels] = useState<any[]>([])
  const [contextOptions, setContextOptions] = useState<{ skills: PickItem[]; memories: PickItem[] }>({ skills: [], memories: [] })
  const [err, setErr] = useState('')
  const [okMsg, setOkMsg] = useState('')

  const load = async () => {
    setLoading(true); setErr('')
    try {
      const r: any = await api(`/api/projects/${projectId}/extension-guest-config`)
      setConfig(r.config)
      setContextOptions({ skills: r.skills || [], memories: r.memories || [] })
      setAvailable(!!r.available)
      setReason(r.reason || '')
      setCanEdit(!!r.can_edit)
    } catch (e: any) {
      setErr(e?.message || '读取访客 Agent 配置失败')
    } finally { setLoading(false) }
  }

  useEffect(() => { void load() }, [projectId])
  useEffect(() => {
    let active = true
    setAdminModels([]); setTrueGuestModels([])
    api(`/api/projects/${projectId}/extension-guest-model-options`).then((r: any) => {
      if (!active) return
      if (Array.isArray(r)) {
        setAdminModels(r); setTrueGuestModels(r)
      } else {
        const fallback = Array.isArray(r?.options) ? r.options : []
        setAdminModels(Array.isArray(r?.admin_options) ? r.admin_options : fallback)
        setTrueGuestModels(Array.isArray(r?.true_guest_options) ? r.true_guest_options : fallback)
      }
    }).catch(() => { if (active) setErr('访客模型目录暂不可用') })
    return () => { active = false }
  }, [projectId])

  const patch = (p: any) => setConfig((c: any) => ({ ...(c || {}), ...p }))
  const patchGate = (k: string, v: any) => patch({ resource_consume_gate: { ...(config?.resource_consume_gate || {}), [k]: v } })
  const patchCustomGate = (key: string, value: string) => patch({ custom_resource_gate: { ...(config?.custom_resource_gate || {}), [key]: value } })
  const patchUrl = (v: string) => patch({ external_urls: { ...(config?.external_urls || {}), payment_url: v } })
  const updateContext = (kind: keyof typeof contextFields, ids: string[], excluded?: boolean) => {
    const field = contextFields[kind]
    setConfig((current: any) => {
      const selected = new Set<string>(current[field] || [])
      for (const id of ids) {
        if (excluded ?? selected.has(id)) selected.delete(id)
        else selected.add(id)
      }
      return { ...current, [field]: [...selected] }
    })
  }

  const save = async () => {
    if (!config) return
    setSaving(true); setErr(''); setOkMsg('')
    try {
      const r: any = await api(`/api/projects/${projectId}/extension-guest-config`, {
        method: 'PATCH', body: JSON.stringify({ config }),
      })
      if (r?.error) throw new Error(r.error)
      setConfig(r.config)
      setOkMsg('已保存')
    } catch (e: any) {
      setErr(e?.message || '保存失败')
    } finally { setSaving(false) }
  }

  if (loading) return <div className="p-4 text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>加载访客 Agent 配置…</div>
  if (!config) return <div className="p-4 text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>{err || '暂无配置'}</div>
  const disabled = !canEdit || saving
  const excludedIds = (items: PickItem[], selectedIds: string[] = []) => {
    const selected = new Set(selectedIds)
    return new Set(items.filter(item => !selected.has(item.id)).map(item => item.id))
  }

  return (
    <div className="p-3 w-full space-y-4">
      {!available && (
        <div className="rounded-lg border px-3 py-2 text-[length:var(--fs-md)]"
          style={{ borderColor: 'rgba(248,113,113,0.35)', background: 'rgba(248,113,113,0.08)', color: 'var(--text-secondary)' }}>
          访客 Agent 仅支持 docker 隔离模式 (USER_ISOLATION_METHOD=docker 且沙箱检查通过)；当前不可用：{reason || 'docker 模式未启用'}
        </div>
      )}
      {!canEdit && (
        <div className="rounded-lg border px-3 py-2 text-[length:var(--fs-md)]"
          style={{ borderColor: 'var(--border-color)', background: 'rgba(255,255,255,0.03)', color: 'var(--text-secondary)' }}>
          仅项目所有者/开发者可以修改访客 Agent 配置；当前为只读。
        </div>
      )}
      <div className="rounded-lg border p-3 space-y-4" style={{ borderColor: 'var(--border-color)', background: 'var(--bg-secondary)' }}>
        <Field label="启用访客 Agent" hint="开启后，符合开放范围的访客可通过 /api/ext/guest_session/create 创建受控容器 Agent">
          <ToggleSwitch checked={!!config.enabled} disabled={disabled} onChange={(v: boolean) => patch({ enabled: v })} />
        </Field>
        <Field label="开放范围 (open)">
          <select disabled={disabled} value={config.open || 'developers'} onChange={(e) => patch({ open: e.target.value })} className={inputCls} style={inputStyle}>
            <option value="developers">仅项目开发者 (developers)</option>
            <option value="guests">登录访客 (guests)</option>
            <option value="everyone">所有人（含匿名访客）(everyone)</option>
          </select>
        </Field>
        <Field label="Admin 使用的模型 guest_agent_model_for_admin" hint="admin 创建 guest agent 时使用；缺失/undefined/模型无效都会直接报错，不做托底。仅支持 claude-code 后端模型">
          <select disabled={disabled} value={config.guest_agent_model_for_admin || ''} onChange={(e) => patch({ guest_agent_model_for_admin: e.target.value })} className={inputCls} style={inputStyle}>
            <option value="">请选择模型</option>
            {adminModels.map((m: any) => <option key={m.key} value={m.key}>{m.label || m.key}</option>)}
            {config.guest_agent_model_for_admin && !adminModels.some((m: any) => m.key === config.guest_agent_model_for_admin) && <option value={config.guest_agent_model_for_admin}>{config.guest_agent_model_for_admin}</option>}
          </select>
        </Field>
        <Field label="真实访客使用的模型 guest_agent_model_for_true_guest" hint="非 admin 访客创建 guest agent 时使用；缺失/undefined/模型无效都会直接报错，不做托底。仅支持 claude-code 后端模型">
          <select disabled={disabled} value={config.guest_agent_model_for_true_guest || ''} onChange={(e) => patch({ guest_agent_model_for_true_guest: e.target.value })} className={inputCls} style={inputStyle}>
            <option value="">请选择模型</option>
            {trueGuestModels.map((m: any) => <option key={m.key} value={m.key}>{m.label || m.key}</option>)}
            {config.guest_agent_model_for_true_guest && !trueGuestModels.some((m: any) => m.key === config.guest_agent_model_for_true_guest) && <option value={config.guest_agent_model_for_true_guest}>{config.guest_agent_model_for_true_guest}</option>}
          </select>
        </Field>
        <Field label="默认技能与记忆" hint="仅注入勾选的项目级或内置条目，不使用个人技能和记忆。">
          <SkillMemoryPicker
            singleTrigger
            dark={dark}
            disabled={disabled}
            skills={contextOptions.skills}
            memories={contextOptions.memories}
            excludedSkills={excludedIds(contextOptions.skills, config.skill_ids)}
            excludedMemories={excludedIds(contextOptions.memories, config.memory_ids)}
            onToggleSkill={id => updateContext('skill', [id])}
            onToggleMemory={id => updateContext('memory', [id])}
            onBulkToggle={updateContext}
          />
        </Field>
        <Field label="访客 Agent 预置提示词 session_prompt" hint="支持 {{guest_uuid}} / {{guest_dir}} / {{mount_dir}} / {{guest_storage_dir}} / {{public_dir}} / {{question}} 占位符">
          <textarea disabled={disabled} rows={5} value={config.session_prompt || ''}
            onChange={(e) => patch({ session_prompt: e.target.value })}
            className="w-full px-3 py-2 rounded-lg text-[length:var(--fs-md)] focus:outline-none" style={inputStyle} />
        </Field>
        <Field label="每位访客的并发会话上限" hint="0 表示不限">
          <input disabled={disabled} type="number" min={0} step={1} value={config.max_parallel_sessions ?? 0} onChange={(e) => patch({ max_parallel_sessions: Number(e.target.value) })} className={inputCls} style={inputStyle} />
        </Field>
        <Field label="每位访客每天反馈上限 max_feedback_a_guest_per_day" hint="每天每个访客只能反馈的次数上限，默认 5">
          <input disabled={disabled} type="number" min={0} step={1} value={config.max_feedback_a_guest_per_day ?? 5} onChange={(e) => patch({ max_feedback_a_guest_per_day: Number(e.target.value) })} className={inputCls} style={inputStyle} />
        </Field>
        <Field label="guest mount dir (拓展级 Guests 根目录，支持 {{extensionDataRoot}} / {{extensionName}} 占位符)" hint="默认 {{extensionDataRoot}}/Guests/{{extensionName}}；{{extensionDataRoot}} 即该拓展数据目录；容器同路径挂载">
          <input disabled={disabled} value={config.mount_dir || ''} onChange={(e) => patch({ mount_dir: e.target.value })} className={inputCls} style={inputStyle} />
        </Field>
        <Field label="guest agent work dir (访客工作目录，支持 {{extensionDataRoot}} / {{extensionName}} / {{guestUUID}} 占位符)" hint="默认 {{extensionDataRoot}}/Guests/{{extensionName}}/{{guestUUID}}/work；位于访客自己的子路径内">
          <input disabled={disabled} value={config.guest_agent_work_dir || ''} onChange={(e) => patch({ guest_agent_work_dir: e.target.value })} className={inputCls} style={inputStyle} />
        </Field>
        <Field label="guest storage dir (guest profile，支持 {{extensionDataRoot}} / {{extensionName}} / {{guestUUID}} 占位符)" hint="默认 {{extensionDataRoot}}/Guests/{{extensionName}}/{{guestUUID}}/profile">
          <input disabled={disabled} value={config.guest_storage_dir || ''} onChange={(e) => patch({ guest_storage_dir: e.target.value })} className={inputCls} style={inputStyle} />
        </Field>
        <Field label="public storage dir (支持 {{extensionDataRoot}} / {{extensionName}} 占位符，只读挂载)" hint="默认 {{extensionDataRoot}}/Guests/{{extensionName}}/Public">
          <input disabled={disabled} value={config.public_storage_dir || ''} onChange={(e) => patch({ public_storage_dir: e.target.value })} className={inputCls} style={inputStyle} />
        </Field>
      </div>

      <div className="rounded-lg border p-3 space-y-4" style={{ borderColor: 'var(--border-color)', background: 'var(--bg-secondary)' }}>
        <div className="text-[length:var(--fs-lg)] font-semibold" style={{ color: 'var(--text-primary)' }}>Resource Consume Gate</div>
        <Field label="type">
          <select disabled={disabled} value={config.resource_consume_gate?.type || 'none'} onChange={(e) => patchGate('type', e.target.value)} className={inputCls} style={inputStyle}>
            <option value="none">none（不校验）</option>
            <option value="remote">remote（远程获取）</option>
          </select>
        </Field>
        <Field label="get_fn" hint="dummy 或 http(s) URL，返回 { allowed_to_use, consumed, remaining }">
          <input disabled={disabled} value={config.resource_consume_gate?.get_fn || 'dummy'} onChange={(e) => patchGate('get_fn', e.target.value)} className={inputCls} style={inputStyle} />
        </Field>
        <Field label="report_consume_fn" hint="dummy 或 http(s) URL，上报 token 消耗">
          <input disabled={disabled} value={config.resource_consume_gate?.report_consume_fn || 'dummy'} onChange={(e) => patchGate('report_consume_fn', e.target.value)} className={inputCls} style={inputStyle} />
        </Field>
        <Field label="访客 Agent token 模拟额度">
          <input disabled={disabled} type="number" min={0} step={1} value={config.mock_token_balance ?? 1000000} onChange={(e) => patch({ mock_token_balance: Number(e.target.value) })} className={inputCls} style={inputStyle} />
        </Field>
        <Field label="自定义资源 1 · type">
          <select disabled={disabled} value={config.custom_resource_gate?.type || 'none'} onChange={(event) => patchCustomGate('type', event.target.value)} className={inputCls} style={inputStyle}>
            <option value="none">none（模拟查询）</option>
            <option value="remote">remote（远程获取）</option>
          </select>
        </Field>
        <Field label="自定义资源 1 · get_fn" hint="dummy 或 http(s) URL，返回 { consumed, remaining }">
          <input disabled={disabled} value={config.custom_resource_gate?.get_fn || 'dummy'} onChange={(event) => patchCustomGate('get_fn', event.target.value)} className={inputCls} style={inputStyle} />
        </Field>
        <Field label="自定义资源 1 · report_consume_fn" hint="预留给自定义资源的后续扣量逻辑">
          <input disabled={disabled} value={config.custom_resource_gate?.report_consume_fn || 'dummy'} onChange={(event) => patchCustomGate('report_consume_fn', event.target.value)} className={inputCls} style={inputStyle} />
        </Field>
        <Field label="自定义资源 1 模拟额度">
          <input disabled={disabled} type="number" min={0} step={1} value={config.mock_custom_balance ?? 1000} onChange={(e) => patch({ mock_custom_balance: Number(e.target.value) })} className={inputCls} style={inputStyle} />
        </Field>
        <Field label="payment url (external_urls.payment_url)" hint="额度不足 (402) 时返回给访客的支付链接">
          <input disabled={disabled} value={config.external_urls?.payment_url || ''} onChange={(e) => patchUrl(e.target.value)} placeholder="https://..." className={inputCls} style={inputStyle} />
        </Field>
      </div>

      {err && <div className="text-[length:var(--fs-md)]" style={{ color: '#f87171' }}>{err}</div>}
      {okMsg && <div className="text-[length:var(--fs-md)]" style={{ color: '#34d399' }}>{okMsg}</div>}
      <div>
        <button type="button" disabled={disabled || (!available && !!config.enabled)} onClick={() => void save()}
          className="h-9 px-4 rounded-xl text-[length:var(--fs-lg)] btn-primary disabled:opacity-50">
          {saving ? '保存中…' : '保存访客 Agent 配置'}
        </button>
      </div>
    </div>
  )
}
