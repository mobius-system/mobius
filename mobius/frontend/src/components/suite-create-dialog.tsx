/**
 * 套件创建 + 投稿弹窗 (2026-11-15, 市场 v0.6).
 *
 * 流程: 从自己的技能里勾选成员 → 填 slug/名称/摘要/许可证 → (可选) 分阶段工作流 →
 *   「创建套件」= 本地保存 (POST /suites/local);
 *   「投稿到市场」= 对已创建套件填版本号提交 (POST /suites/submit),
 *   成员必须全部已发布过市场, 否则列出未发布成员让用户先去发布.
 */
import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { AlertCircle, CheckCircle2, Loader2, Package, Plus, Send, X } from 'lucide-react'
import { api, useStore } from '../store'
import { publishSkillToMarket } from '../services/skill-market'
import { closeMobileSheet } from '../services/mobile-sheet'

type OwnSkill = { id: string; name: string; description?: string; market?: any; submission_status?: string }

type LocalSuite = {
  slug: string
  name?: string
  summary?: string
  version: string
  license?: string
  members: Array<{ skill_id: string; path: string; dir_name: string; slug: string }>
  submission?: { id?: string; status?: string; submitted_at?: string }
}

export function SuiteCreateDialog({ onClose, onCreated }: { onClose: () => void; onCreated?: () => void }) {
  const { theme } = useStore()
  const dark = theme !== 'light'
  const close = () => closeMobileSheet(onClose)

  const [skills, setSkills] = useState<OwnSkill[]>([])
  const [loadingSkills, setLoadingSkills] = useState(true)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())

  const [slug, setSlug] = useState('')
  const [name, setName] = useState('')
  const [summary, setSummary] = useState('')
  const [license, setLicense] = useState('MIT')

  const [creating, setCreating] = useState(false)
  const [created, setCreated] = useState<LocalSuite | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const [submitVersion, setSubmitVersion] = useState('1.0.0')
  const [submitting, setSubmitting] = useState(false)

  // 同步添加技能: 没有合适的成员时不必关弹窗去技能页新建 —— 直接在这里创建,
  // 创建成功立刻进入可选列表并自动勾上 (与技能页「添加」的 POST /api/skills 同一链路).
  const [newSkillName, setNewSkillName] = useState('')
  const [newSkillDesc, setNewSkillDesc] = useState('')
  const [newSkillBody, setNewSkillBody] = useState('')
  // 正文默认展开: 新建技能的价值就在正文, 折叠起来多数人会漏填又得到占位骨架.
  const [newSkillExpanded, setNewSkillExpanded] = useState(true)
  const [addingSkill, setAddingSkill] = useState(false)
  // 行内发布: 未发布成员点「发布」直接走技能投稿链路, 不必离开套件弹窗.
  const [publishingId, setPublishingId] = useState('')

  useEffect(() => {
    let alive = true
    setLoadingSkills(true)
    api('/api/skills?scope=user').then((res: any) => {
      if (!alive) return
      const list = Array.isArray(res) ? res : (res?.skills || [])
      setSkills(list.map((s: any) => ({
        id: String(s.id),
        name: String(s.name || s.id),
        description: s.description || '',
        market: s.market || (s as any).market_meta || null,
        submission_status: (s as any).submission_status || '',
      })))
    }).catch(() => alive && setSkills([])).finally(() => alive && setLoadingSkills(false))
    return () => { alive = false }
  }, [])

  // 成员状态三态: published(已发布, 可投稿件) / reviewing(已投稿待审核) / unpublished(未发布).
  // 已投稿 (slug+version+sha256 已登记, submission_status=pending_review 等) 不等于已发布:
  // 市场审核通过前不能作为套件成员投稿, 但也绝不能再显示「发布」按钮 —— 那会重复投稿.
  const memberStateMap = useMemo(() => {
    const map = new Map<string, 'published' | 'reviewing' | 'unpublished'>()
    for (const s of skills) {
      const m = s.market
      const hasIds = !!(m && m.slug && m.version && m.sha256)
      const status = String(m?.submission_status || s.submission_status || '')
      if (!hasIds) { map.set(s.id, 'unpublished'); continue }
      // 无投稿状态 = 从市场导入的, 本来就在市场上 -> 已发布
      if (!status || status === 'approved') { map.set(s.id, 'published'); continue }
      if (status === 'pending_review' || status === 'submitting' || status === 'in_review') { map.set(s.id, 'reviewing'); continue }
      // rejected / error 等打回态 -> 需重新发布
      map.set(s.id, (status === 'rejected' || status === 'error') ? 'unpublished' : 'published')
    }
    return map
  }, [skills])
  const selectedSkills = skills.filter(s => selectedIds.has(s.id))
  const unpublishedSelected = selectedSkills.filter(s => !memberStateMap.has(s.id) || memberStateMap.get(s.id) === 'unpublished')
  const reviewingSelected = selectedSkills.filter(s => memberStateMap.get(s.id) === 'reviewing')

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(''), 4000)
    return () => window.clearTimeout(timer)
  }, [notice])

  const addSkillNow = async () => {
    const name = newSkillName.trim()
    if (!name || addingSkill) return
    setAddingSkill(true); setError('')
    try {
      // 与技能页「直接编辑/粘贴」同一条链路 (POST /api/skills/import-file):
      // POST /api/skills 是 npx skills add (装市场包), 不适合现场新建.
      // 名称/描述/正文都来自输入, 没填正文时才落骨架占位.
      const desc = newSkillDesc.trim() || `${name} 技能`
      const body = newSkillBody.trim() || '（待补充正文）'
      const frontmatter = ['---', `name: ${name}`, `description: ${desc.replace(/\n/g, ' ')}`, '---', '', body]
      const r: any = await api('/api/skills/import-file', {
        method: 'POST',
        body: JSON.stringify({
          name,
          content: frontmatter.join('\n'),
          filename: `${name}.md`,
        }),
      })
      const importedIds = (Array.isArray(r?.skills) ? r.skills : []).map((x: any) => String(x.id || x))
      const res: any = await api('/api/skills')
      const list = Array.isArray(res) ? res : (res?.skills || [])
      setSkills(list.map((x: any) => ({
        id: String(x.id),
        name: String(x.name || x.id),
        description: x.description || '',
        market: x.market || (x as any).market_meta || null,
        submission_status: (x as any).submission_status || '',
      })))
      // import-file 返回导入结果; 按名字兜底找一次
      const fresh = list.find((x: any) => importedIds.includes(String(x.id))
        || String(x.name) === name
        || String(x.id).endsWith(`:${name}`))
      if (fresh) {
        const id = String(fresh.id)
        setSelectedIds(prev => new Set(prev).add(id))
        setNotice(`已添加技能「${name}」并勾选为套件成员`)
      } else {
        setNotice(`技能「${name}」已创建, 请在列表中手动勾选`)
      }
      setNewSkillName('')
      setNewSkillDesc('')
      setNewSkillBody('')
    } catch (e: any) {
      setError(e?.message || '添加技能失败')
    } finally {
      setAddingSkill(false)
    }
  }

  const publishMemberNow = async (skillId: string, name: string) => {
    if (publishingId) return
    setPublishingId(skillId); setError(''); setNotice('')
    try {
      await publishSkillToMarket({
        skillId,
        slug: name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || `skill-${Date.now()}`,
        version: '1.0.0',
        license: 'MIT',
      })
      const res: any = await api('/api/skills')
      const list = Array.isArray(res) ? res : (res?.skills || [])
      setSkills(list.map((x: any) => ({
        id: String(x.id),
        name: String(x.name || x.id),
        description: x.description || '',
        market: x.market || (x as any).market_meta || null,
        submission_status: (x as any).submission_status || '',
      })))
      setNotice(`技能「${name}」已提交发布, 市场审核通过后即可投稿套件`)
    } catch (e: any) {
      setError(e?.message || '发布失败')
    } finally {
      setPublishingId('')
    }
  }

  const toggle = (id: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id); else next.add(id)
      return next
    })
  }

  const canCreate = slug.trim() && name.trim() && summary.trim() && selectedSkills.length > 0 && !creating

  const doCreate = async () => {
    setCreating(true); setError(''); setNotice('')
    try {
      const result: any = await api('/api/skill-market/suites/local', {
        method: 'POST',
        body: JSON.stringify({
          slug: slug.trim(),
          name: name.trim(),
          summary: summary.trim(),
          license: license.trim() || 'MIT',
          members: selectedSkills.map(s => ({ skill_id: s.id })),
        }),
      })
      setCreated(result.suite)
      setNotice(`套件「${result.suite.name}」已创建 (本地)`)
      onCreated?.()
    } catch (e: any) {
      setError(e?.message || '创建套件失败')
    } finally {
      setCreating(false)
    }
  }

  const doSubmit = async () => {
    if (!created) return
    setSubmitting(true); setError(''); setNotice('')
    try {
      const result: any = await api('/api/skill-market/suites/submit', {
        method: 'POST',
        body: JSON.stringify({ slug: created.slug, version: submitVersion.trim() }),
      })
      const status = result?.submission?.status || 'pending_review'
      setNotice(status === 'pending_review' ? '已投稿, 等待市场审核' : `投稿状态: ${status}`)
    } catch (e: any) {
      setError(e?.message || '投稿失败')
    } finally {
      setSubmitting(false)
    }
  }

  const inputCls = 'h-9 w-full rounded-lg border px-3 text-[length:var(--fs-md)] outline-none focus:border-violet-500/50'
  const inputStyle = { background: 'var(--input-bg)', borderColor: 'var(--input-border)', color: 'var(--text-primary)' }

  return createPortal(
    <div className="mobius-sheet-overlay easy-modal-overlay-in fixed inset-0 z-[100] flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="创建套件">
      <button type="button" className="absolute inset-0 bg-black/60 backdrop-blur-sm" aria-label="关闭创建套件" onClick={close} />
      <div className="mobius-sheet-panel easy-modal-panel-in relative flex max-h-[min(720px,calc(100vh-32px))] w-[min(680px,calc(100vw-32px))] flex-col overflow-hidden rounded-2xl shadow-2xl" style={{ background: 'var(--modal-bg)', border: '1px solid var(--border-color)' }}>
        <header className="flex items-center justify-between gap-3 border-b px-5 py-3" style={{ borderColor: 'var(--border-color)' }}>
          <div className="flex min-w-0 items-center gap-2">
            <Package className="h-4 w-4 flex-shrink-0" style={{ color: '#a855f7' }} />
            <h3 className="truncate text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>创建套件</h3>
            <span className="text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>把自己的技能打包成套件并投稿市场</span>
          </div>
          <button type="button" onClick={close} aria-label="关闭" className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg border transition-colors hover:bg-[var(--bg-card-hover)]" style={{ borderColor: 'var(--border-color)', color: 'var(--text-muted)' }}>
            <X className="h-4 w-4" />
          </button>
        </header>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {notice && (
            <div className="flex items-center gap-1.5 rounded-lg border px-3 py-2 text-[length:var(--fs-sm)]" style={{ borderColor: 'rgba(16,185,129,.3)', background: 'rgba(16,185,129,.08)', color: '#10b981' }}>
              <CheckCircle2 className="h-4 w-4 flex-shrink-0" /> {notice}
            </div>
          )}
          {error && (
            <div className="flex items-start gap-1.5 rounded-lg border px-3 py-2 text-[length:var(--fs-sm)]" style={{ borderColor: 'rgba(239,68,68,.3)', background: 'rgba(239,68,68,.08)', color: '#ef4444' }}>
              <AlertCircle className="mt-0.5 h-4 w-4 flex-shrink-0" /> {error}
            </div>
          )}

          {!created ? (
            <>
              {/* 基本信息 */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block">
                  <span className="mb-1 block text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>套件标识 (slug) *</span>
                  <input value={slug} onChange={e => setSlug(e.target.value)} placeholder="my-suite" className={inputCls} style={inputStyle} disabled={creating} />
                  <span className="mt-1 block text-[length:var(--fs-2xs)]" style={{ color: 'var(--text-muted)' }}>3-80 位小写字母/数字/短横线, 投稿后即市场标识</span>
                </label>
                <label className="block">
                  <span className="mb-1 block text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>套件名称 *</span>
                  <input value={name} onChange={e => setName(e.target.value)} placeholder="例如: 组会汇报与答辩" className={inputCls} style={inputStyle} disabled={creating} />
                </label>
                <label className="block sm:col-span-2">
                  <span className="mb-1 block text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>摘要 *</span>
                  <textarea value={summary} onChange={e => setSummary(e.target.value)} placeholder="这个套件解决什么问题、覆盖哪些阶段" rows={2}
                    className="w-full resize-none rounded-lg border px-3 py-2 text-[length:var(--fs-md)] outline-none focus:border-violet-500/50" style={inputStyle} disabled={creating} />
                </label>
                <label className="block">
                  <span className="mb-1 block text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>许可证</span>
                  <input value={license} onChange={e => setLicense(e.target.value)} placeholder="MIT" className={inputCls} style={inputStyle} disabled={creating} />
                </label>
              </div>

              {/* 成员勾选 */}
              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="text-[length:var(--fs-sm)] font-medium" style={{ color: 'var(--text-primary)' }}>成员技能 ({selectedSkills.length} 已选)</span>
                  {selectedSkills.length > 0 && (
                    <button type="button" onClick={() => setSelectedIds(new Set())} className="text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>清空选择</button>
                  )}
                </div>
                {/* 同步添加: 列表里没有想要的 → 现场新建 (名称+描述必看得到, 正文可展开填), 创建即自动勾选 */}
                <div className="mb-2 rounded-lg border p-2" style={{ borderColor: 'rgba(168,85,247,.25)', background: 'color-mix(in srgb, rgba(168,85,247,.04), transparent)' }}>
                  <div className="flex items-center gap-1.5">
                    <span className="flex-shrink-0 text-[length:var(--fs-xs)] font-medium" style={{ color: '#c084fc' }}>现场新建技能</span>
                    <button
                      type="button"
                      onClick={() => setNewSkillExpanded(v => !v)}
                      className="ml-auto flex-shrink-0 text-[length:var(--fs-2xs)]"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {newSkillExpanded ? '收起' : '填正文'}
                    </button>
                  </div>
                  <div className="mt-1.5 flex flex-col gap-1.5 sm:flex-row">
                    <input
                      value={newSkillName}
                      onChange={e => setNewSkillName(e.target.value)}
                      placeholder="技能名称 (必填)"
                      disabled={addingSkill || creating}
                      className="h-8 min-w-0 flex-1 rounded-lg border px-2.5 text-[length:var(--fs-sm)] outline-none focus:border-violet-500/50"
                      style={inputStyle}
                    />
                    <input
                      value={newSkillDesc}
                      onChange={e => setNewSkillDesc(e.target.value)}
                      placeholder="简短说明 (选填)"
                      disabled={addingSkill || creating}
                      className="h-8 min-w-0 flex-1 rounded-lg border px-2.5 text-[length:var(--fs-sm)] outline-none focus:border-violet-500/50"
                      style={inputStyle}
                    />
                    <button
                      type="button"
                      onClick={() => void addSkillNow()}
                      disabled={!newSkillName.trim() || addingSkill || creating}
                      className="inline-flex h-8 flex-shrink-0 items-center gap-1 rounded-lg px-2.5 text-[length:var(--fs-xs)] transition-colors disabled:opacity-50"
                      style={{ background: 'rgba(168,85,247,.12)', color: '#c084fc' }}
                      title="创建技能并加入套件成员"
                    >
                      {addingSkill ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
                      添加
                    </button>
                  </div>
                  {newSkillExpanded && (
                    <textarea
                      value={newSkillBody}
                      onChange={e => setNewSkillBody(e.target.value)}
                      placeholder="技能正文 (SKILL.md 内容, 提示词/操作步骤等; 留空则生成占位, 之后在技能列表补)"
                      rows={4}
                      disabled={addingSkill || creating}
                      className="mt-1.5 w-full resize-none rounded-lg border px-2.5 py-2 text-[length:var(--fs-sm)] outline-none focus:border-violet-500/50"
                      style={inputStyle}
                    />
                  )}
                </div>
                {unpublishedSelected.length > 0 && (
                  <div className="mb-2 rounded-lg border px-3 py-2 text-[length:var(--fs-xs)]" style={{ borderColor: 'rgba(245,158,11,.3)', background: 'rgba(245,158,11,.08)', color: '#f59e0b' }}>
                    {unpublishedSelected.length} 个所选技能尚未发布到市场, 点成员行的「发布」可直接提交 (审核通过后即可投稿套件): {unpublishedSelected.map(s => s.name).join('、')}
                  </div>
                )}
                {reviewingSelected.length > 0 && (
                  <div className="mb-2 rounded-lg border px-3 py-2 text-[length:var(--fs-xs)]" style={{ borderColor: 'rgba(96,165,250,.3)', background: 'rgba(96,165,250,.08)', color: '#60a5fa' }}>
                    {reviewingSelected.length} 个所选技能已提交发布、等待市场审核, 通过后即可投稿套件: {reviewingSelected.map(s => s.name).join('、')}
                  </div>
                )}
                <div className="max-h-56 space-y-1 overflow-y-auto rounded-lg border p-2" style={{ borderColor: 'var(--border-color)' }}>
                  {loadingSkills ? (
                    <div className="flex items-center justify-center gap-2 py-6 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
                      <Loader2 className="h-4 w-4 animate-spin" /> 正在加载你的技能…
                    </div>
                  ) : skills.length === 0 ? (
                    <div className="py-6 text-center text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>还没有用户级技能</div>
                  ) : skills.map(skill => {
                    const checked = selectedIds.has(skill.id)
                    const memberState = memberStateMap.get(skill.id) || 'unpublished'
                    return (
                      <button key={skill.id} type="button" onClick={() => toggle(skill.id)}
                        className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-[var(--bg-card-hover)]">
                        <input type="checkbox" checked={checked} readOnly className="accent-violet-500" />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[length:var(--fs-sm)]" style={{ color: 'var(--text-primary)' }}>{skill.name}</span>
                          {skill.description && <span className="block truncate text-[length:var(--fs-2xs)]" style={{ color: 'var(--text-muted)' }}>{skill.description}</span>}
                        </span>
                        {memberState === 'published' ? (
                          <span className="flex-shrink-0 rounded px-1.5 py-px text-[length:var(--fs-2xs)]" style={{ background: 'rgba(16,185,129,.12)', color: '#10b981' }}>已发布</span>
                        ) : memberState === 'reviewing' ? (
                          <span
                            className="flex-shrink-0 rounded px-1.5 py-px text-[length:var(--fs-2xs)]"
                            style={{ background: 'rgba(96,165,250,.12)', color: '#60a5fa' }}
                            title="已提交发布, 等待市场审核; 通过后即可作为套件成员投稿"
                          >
                            审核中
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={(event) => { event.stopPropagation(); void publishMemberNow(skill.id, skill.name) }}
                            disabled={!!publishingId}
                            title="发布这个技能到市场 (提交审核), 通过后即可投稿套件"
                            className="flex-shrink-0 rounded px-1.5 py-px text-[length:var(--fs-2xs)] transition-colors disabled:opacity-50"
                            style={{ background: 'rgba(245,158,11,.12)', color: '#f59e0b' }}
                          >
                            {publishingId === skill.id ? '发布中…' : '发布'}
                          </button>
                        )}
                      </button>
                    )
                  })}
                </div>
              </div>
            </>
          ) : (
            /* 已创建 → 投稿面板 */
            <div className="space-y-3">
              <div className="rounded-lg border p-3" style={{ borderColor: 'var(--border-color)', background: 'var(--input-bg)' }}>
                <div className="text-[length:var(--fs-md)] font-semibold" style={{ color: 'var(--text-primary)' }}>{created.name}</div>
                <div className="mt-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-secondary)' }}>{created.summary}</div>
                <div className="mt-2 text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>
                  slug: <span className="font-mono">{created.slug}</span> · {created.members.length} 个成员 · {created.license}
                </div>
              </div>
              {unpublishedSelected.length > 0 || reviewingSelected.length > 0 ? (
                <div className="space-y-2">
                  {unpublishedSelected.length > 0 && (
                    <div className="rounded-lg border px-3 py-2 text-[length:var(--fs-sm)]" style={{ borderColor: 'rgba(245,158,11,.3)', background: 'rgba(245,158,11,.08)', color: '#f59e0b' }}>
                      有 {unpublishedSelected.length} 个成员未发布到市场。回到成员列表点「发布」提交审核, 通过后这里即可投稿。
                    </div>
                  )}
                  {reviewingSelected.length > 0 && (
                    <div className="rounded-lg border px-3 py-2 text-[length:var(--fs-sm)]" style={{ borderColor: 'rgba(96,165,250,.3)', background: 'rgba(96,165,250,.08)', color: '#60a5fa' }}>
                      有 {reviewingSelected.length} 个成员已提交发布、等待市场审核（{reviewingSelected.map(s => s.name).join('、')}）, 审核通过后这里即可投稿。
                    </div>
                  )}
                </div>
              ) : (
                <label className="block">
                  <span className="mb-1 block text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>投稿版本号</span>
                  <div className="flex gap-2">
                    <input value={submitVersion} onChange={e => setSubmitVersion(e.target.value)} placeholder="1.0.0" className={inputCls} style={inputStyle} disabled={submitting} />
                    <button type="button" onClick={doSubmit} disabled={submitting || !/^\d+\.\d+\.\d+$/.test(submitVersion.trim())}
                      className="inline-flex h-9 flex-shrink-0 items-center gap-1.5 rounded-lg px-4 text-[length:var(--fs-sm)] font-medium transition-colors disabled:opacity-50"
                      style={{ background: 'rgba(168,85,247,.15)', color: '#c084fc' }}>
                      {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
                      投稿到市场
                    </button>
                  </div>
                  <span className="mt-1 block text-[length:var(--fs-2xs)]" style={{ color: 'var(--text-muted)' }}>
                    投稿 = 等待市场审核 (202); 幂等键由内容派生, 超时重试自动复用同一键
                  </span>
                </label>
              )}
            </div>
          )}
        </div>

        <footer className="flex flex-shrink-0 items-center justify-end gap-2 border-t px-5 py-3" style={{ borderColor: 'var(--border-color)' }}>
          {!created && (
            <button type="button" onClick={doCreate} disabled={!canCreate}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg px-4 text-[length:var(--fs-sm)] font-medium transition-colors disabled:opacity-50"
              style={{ background: 'rgba(168,85,247,.15)', color: '#c084fc' }}>
              {creating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
              {creating ? '创建中…' : '创建套件'}
            </button>
          )}
          <button type="button" onClick={close} className="h-9 rounded-lg border px-4 text-[length:var(--fs-sm)] transition-colors hover:bg-[var(--bg-card-hover)]" style={{ borderColor: 'var(--border-color)', color: 'var(--text-secondary)' }}>
            {created ? '完成' : '取消'}
          </button>
        </footer>
      </div>
    </div>,
    document.body,
  )
}
