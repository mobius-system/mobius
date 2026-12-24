import { useState } from 'react'
import { createPortal } from 'react-dom'
import { AlertCircle, CheckCircle2, Clock, Loader2, RefreshCw, Upload, X } from 'lucide-react'
import { closeMobileSheet } from '../services/mobile-sheet'
import {
  publishSkillToMarket,
  refreshSkillMarketSubmission,
  type MarketSubmission,
} from '../services/skill-market'

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const VERSION_RE = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

// 市场当前使用的分类词表 (从公开技能 manifest 统计); 必填 1-16 个.
const MARKET_CATEGORIES = [
  { value: 'research', label: '研究' },
  { value: 'medicine', label: '医学' },
  { value: 'writing', label: '写作' },
  { value: 'presentations', label: '演示' },
  { value: 'literature', label: '文献' },
  { value: 'grants', label: '基金' },
  { value: 'citations', label: '引用' },
  { value: 'review', label: '审阅' },
  { value: 'chemistry', label: '化学' },
  { value: 'databases', label: '数据库' },
] as const

function guessCategory(text: string): string {
  const value = text.toLowerCase()
  if (/医学|medicine|临床|医疗|clinical/.test(value)) return 'medicine'
  if (/化学|chemistry|分子|material/.test(value)) return 'chemistry'
  if (/演示|幻灯片|slide|presentation|答辩/.test(value)) return 'presentations'
  if (/文献|literature|paper|论文|综述/.test(value)) return 'literature'
  if (/写作|writing|文稿|编辑/.test(value)) return 'writing'
  if (/引用|citation|参考文献/.test(value)) return 'citations'
  if (/基金|grant|申请/.test(value)) return 'grants'
  if (/数据库|database|sql|数据/.test(value)) return 'databases'
  if (/审阅|review|评审/.test(value)) return 'review'
  return 'research'
}

function slugify(value: string) {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
}

function statusMeta(status?: string) {
  if (status === 'published') return { label: '已发布', color: '#10b981', bg: 'rgba(16,185,129,.12)' }
  if (status === 'rejected') return { label: '已驳回', color: '#ef4444', bg: 'rgba(239,68,68,.12)' }
  if (status === 'pending_review' || status === 'submitting') return { label: '待审核', color: '#f59e0b', bg: 'rgba(245,158,11,.12)' }
  if (status === 'error') return { label: '提交失败', color: '#ef4444', bg: 'rgba(239,68,68,.12)' }
  return null
}

export function SkillPublishDialog({
  skill,
  onClose,
  onPublished,
}: {
  skill: any
  onClose: () => void
  onPublished?: () => void
}) {
  const market = skill?.market || null
  const importedSlug = String(market?.slug || '')
  const importedPublisher = String(market?.publisher?.alias || '')
  // 从市场导入的技能 slug 已被原发布者占用; 默认加 -mobius 后缀, 避免直接 409.
  const defaultSlug = importedSlug && importedPublisher && importedPublisher !== 'mobius'
    ? `${importedSlug}-mobius`
    : importedSlug || slugify(String(skill?.name || ''))
  const [name, setName] = useState(String(skill?.name || ''))
  const [slug, setSlug] = useState(String(defaultSlug))
  const [version, setVersion] = useState(String(market?.version || '1.0.0'))
  const [license, setLicense] = useState(String(market?.license || 'MIT'))
  const [summary, setSummary] = useState(String(skill?.description || ''))
  const [categories, setCategories] = useState<string[]>(() => {
    const existing = Array.isArray(market?.categories)
      ? market.categories.map(String).filter((value: string) => MARKET_CATEGORIES.some(item => item.value === value))
      : []
    if (existing.length > 0) return existing.slice(0, 16)
    return [guessCategory(`${skill?.name || ''} ${skill?.description || ''}`)]
  })
  const [submitting, setSubmitting] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const [submission, setSubmission] = useState<MarketSubmission | null>(null)
  const [status, setStatus] = useState<string>(String(market?.submission_status || ''))

  const close = () => closeMobileSheet(onClose)
  const currentStatus = statusMeta(status)

  const submit = async () => {
    setError('')
    if (!SLUG_RE.test(slug)) {
      setError('技能标识 (slug) 只能使用小写字母、数字和短横线，且不能以短横线开头/结尾')
      return
    }
    if (!VERSION_RE.test(version)) {
      setError('版本号必须是 SemVer 2.0.0，例如 1.0.0')
      return
    }
    if (!license.trim()) {
      setError('请填写许可证（例如 MIT、CC-BY-4.0）')
      return
    }
    if (categories.length === 0) {
      setError('请至少选择一个分类')
      return
    }
    setSubmitting(true)
    try {
      const result = await publishSkillToMarket({
        skillId: String(skill.id),
        slug,
        version,
        license: license.trim(),
        name: name.trim() || undefined,
        summary: summary.trim() || undefined,
        categories,
      })
      setSubmission(result.submission)
      setStatus(result.submission?.status || 'pending_review')
      onPublished?.()
    } catch (err: any) {
      const code = String(err?.code || '')
      const message = String(err?.message || '提交失败')
      if (code === 'slug_conflict' || /slug_conflict|slug.*冲突/i.test(message)) {
        setError('技能标识 (slug) 已被市场占用，请换一个，例如在末尾加 -mobius 或你自己的前缀')
      } else if (code === 'version_conflict' || /version_conflict/i.test(message)) {
        setError('该版本已存在，请升级版本号后重试')
      } else if (code === 'idempotency_conflict') {
        setError('同一幂等键提交了不同内容，请修改版本号后重试')
      } else {
        setError(message)
      }
    } finally {
      setSubmitting(false)
    }
  }

  const refresh = async () => {
    setRefreshing(true)
    setError('')
    try {
      const result = await refreshSkillMarketSubmission(String(skill.id))
      if (result.submission) {
        setSubmission(result.submission)
        setStatus(result.submission.status)
      } else {
        setStatus('')
      }
      onPublished?.()
    } catch (err: any) {
      setError(err?.message || '刷新状态失败')
    } finally {
      setRefreshing(false)
    }
  }

  return createPortal(
    <div className="mobius-sheet-overlay easy-modal-overlay-in fixed inset-0 z-[100] flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="发布到技能市场" data-testid="skill-publish-dialog">
      <button type="button" className="absolute inset-0 bg-black/60 backdrop-blur-sm" aria-label="关闭发布弹窗" onClick={close} />
      <div className="mobius-sheet-panel easy-modal-panel-in relative flex max-h-[min(760px,calc(100vh-32px))] w-[min(600px,calc(100vw-32px))] flex-col overflow-hidden rounded-2xl shadow-2xl" style={{ background: 'var(--modal-bg)', border: '1px solid var(--border-color)' }}>
        <header className="flex items-start justify-between gap-3 border-b px-5 py-3" style={{ borderColor: 'var(--border-color)' }}>
          <div className="min-w-0">
            <h3 className="text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>发布到技能市场</h3>
            <p className="mt-0.5 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>提交后进入 NutshellAI 审核，通过后才出现在公开目录。</p>
          </div>
          <button type="button" onClick={close} className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg border transition-colors hover:bg-[var(--bg-card-hover)]" style={{ borderColor: 'var(--border-color)', color: 'var(--text-muted)' }} aria-label="关闭">
            <X className="h-4 w-4" />
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {currentStatus && (
            <div className="mb-3 flex items-center gap-2 rounded-lg border px-3 py-2 text-[length:var(--fs-sm)]" style={{ borderColor: 'var(--border-color)', background: currentStatus.bg, color: currentStatus.color }}>
              {status === 'published' ? <CheckCircle2 className="h-4 w-4" /> : status === 'pending_review' ? <Clock className="h-4 w-4" /> : <AlertCircle className="h-4 w-4" />}
              <span className="flex-1">
                当前状态：{currentStatus.label}
                {submission?.rejection?.message ? ` · ${submission.rejection.message}` : ''}
                {market?.submission_error && status === 'error' ? ` · ${market.submission_error}` : ''}
              </span>
              {market?.submission_id && (
                <button type="button" onClick={refresh} disabled={refreshing} className="inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[length:var(--fs-xs)] disabled:opacity-50" style={{ borderColor: 'var(--border-color)' }}>
                  <RefreshCw className={`h-3 w-3 ${refreshing ? 'animate-spin' : ''}`} /> 刷新
                </button>
              )}
            </div>
          )}

          <div className="grid gap-3">
            <label className="grid gap-1">
              <span className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>技能标识 (slug)</span>
              <input value={slug} onChange={event => setSlug(event.target.value.trim())} disabled={submitting}
                placeholder="mobius-my-skill"
                data-testid="skill-publish-slug"
                className="h-9 rounded-lg border px-2.5 font-mono text-[length:var(--fs-sm)] focus:outline-none"
                style={{ borderColor: 'var(--input-border)', background: 'var(--input-bg)', color: 'var(--text-primary)' }} />
              <span className="text-[length:var(--fs-2xs)]" style={{ color: 'var(--text-muted)' }}>小写字母、数字、短横线；市场内全局唯一。</span>
            </label>

            <div className="grid gap-1">
              <span className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>分类（必选，1-16 个）</span>
              <div className="flex flex-wrap gap-1.5">
                {MARKET_CATEGORIES.map(item => {
                  const active = categories.includes(item.value)
                  return (
                    <button
                      key={item.value}
                      type="button"
                      onClick={() => setCategories(previous => active
                        ? previous.filter(value => value !== item.value)
                        : previous.length >= 16 ? previous : [...previous, item.value])}
                      disabled={submitting}
                      data-testid={`skill-publish-category-${item.value}`}
                      className="rounded-full border px-2.5 py-1 text-[length:var(--fs-xs)] transition-colors disabled:opacity-50"
                      style={active
                        ? { borderColor: 'rgba(96,165,250,.6)', background: 'rgba(59,130,246,.16)', color: '#60a5fa' }
                        : { borderColor: 'var(--input-border)', color: 'var(--text-muted)' }}
                    >{item.label}</button>
                  )
                })}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="grid gap-1">
                <span className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>版本</span>
                <input value={version} onChange={event => setVersion(event.target.value.trim())} disabled={submitting}
                  placeholder="1.0.0"
                  data-testid="skill-publish-version"
                  className="h-9 rounded-lg border px-2.5 font-mono text-[length:var(--fs-sm)] focus:outline-none"
                  style={{ borderColor: 'var(--input-border)', background: 'var(--input-bg)', color: 'var(--text-primary)' }} />
              </label>
              <label className="grid gap-1">
                <span className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>许可证</span>
                <input value={license} onChange={event => setLicense(event.target.value)} disabled={submitting}
                  placeholder="MIT"
                  data-testid="skill-publish-license"
                  className="h-9 rounded-lg border px-2.5 text-[length:var(--fs-sm)] focus:outline-none"
                  style={{ borderColor: 'var(--input-border)', background: 'var(--input-bg)', color: 'var(--text-primary)' }} />
              </label>
            </div>

            <label className="grid gap-1">
              <span className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>名称</span>
              <input value={name} onChange={event => setName(event.target.value)} disabled={submitting}
                className="h-9 rounded-lg border px-2.5 text-[length:var(--fs-sm)] focus:outline-none"
                style={{ borderColor: 'var(--input-border)', background: 'var(--input-bg)', color: 'var(--text-primary)' }} />
            </label>

            <label className="grid gap-1">
              <span className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>摘要</span>
              <textarea value={summary} onChange={event => setSummary(event.target.value)} disabled={submitting} rows={3}
                className="rounded-lg border px-2.5 py-2 text-[length:var(--fs-sm)] focus:outline-none"
                style={{ borderColor: 'var(--input-border)', background: 'var(--input-bg)', color: 'var(--text-primary)' }} />
            </label>
          </div>

          <div className="mt-3 rounded-lg border px-3 py-2 text-[length:var(--fs-xs)]" style={{ borderColor: 'var(--border-color)', color: 'var(--text-muted)' }}>
            发布只读取当前 SKILL.md 与技能目录，不会改动 Mobius 内部编辑方式。首次提交保留 slug；后续同 slug 提交新版本继续进入审核。
          </div>

          {error && (
            <div className="mt-3 flex items-start gap-1.5 rounded-lg border px-3 py-2 text-[length:var(--fs-sm)]" style={{ borderColor: 'rgba(239,68,68,.3)', background: 'rgba(239,68,68,.08)', color: '#ef4444' }}>
              <AlertCircle className="mt-0.5 h-4 w-4 flex-shrink-0" /> {error}
            </div>
          )}
        </div>

        <footer className="flex items-center justify-end gap-2 border-t px-5 py-3" style={{ borderColor: 'var(--border-color)' }}>
          <button type="button" onClick={close} disabled={submitting} className="h-8 rounded-lg border px-3 text-[length:var(--fs-sm)] disabled:opacity-50" style={{ borderColor: 'var(--input-border)', color: 'var(--text-muted)' }}>关闭</button>
          <button type="button" onClick={submit} disabled={submitting || status === 'pending_review'}
            data-testid="skill-publish-submit"
            className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-[length:var(--fs-sm)] font-medium text-white transition-colors disabled:opacity-50"
            style={{ background: '#059669' }}>
            {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
            {submitting ? '正在打包并提交…' : status === 'pending_review' ? '已提交，等待审核' : '提交审核'}
          </button>
        </footer>
      </div>
    </div>,
    document.body,
  )
}
