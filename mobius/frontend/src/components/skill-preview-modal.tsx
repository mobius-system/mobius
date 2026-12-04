/**
 * 技能正文预览 (欢迎页「记忆和技能」用).
 *
 * 欢迎页没有 session, 因此走目录接口:
 *   - 用户级: GET /api/skills/:id
 *   - 项目级 / 内置: GET /api/skills/catalog/:id
 * 只读弹层; 与执行页的会话 context-item 预览互补.
 */
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { FileText, Loader2, X } from 'lucide-react'
import { api } from '../store'
import { closeMobileSheet } from '../services/mobile-sheet'

export type SkillPreviewItem = {
  id: string
  name: string
  description?: string
  scope?: string
}

const SCOPE_LABEL: Record<string, string> = {
  user: '用户级',
  project: '项目级',
  builtin: '内置',
  issue: '任务级',
}

export function SkillPreviewModal({ item, onClose }: { item: SkillPreviewItem; onClose: () => void }) {
  const overlayRef = useRef<HTMLDivElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const [body, setBody] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const close = () => closeMobileSheet(onClose, overlayRef.current)

  useEffect(() => {
    let cancelled = false
    const base = item.scope === 'user' ? '/api/skills' : '/api/skills/catalog'
    api(`${base}/${encodeURIComponent(item.id)}`)
      .then((data: any) => {
        if (cancelled) return
        setBody(typeof data?.body === 'string' && data.body ? data.body : '（该技能没有正文内容）')
      })
      .catch((e: any) => {
        if (!cancelled) setError(e?.message || '加载正文失败')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => { cancelled = true }
  }, [item.id, item.scope])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      close()
    }
    document.addEventListener('keydown', onKey)
    window.setTimeout(() => panelRef.current?.focus(), 0)
    return () => document.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return createPortal(
    <div
      ref={overlayRef}
      className="mobius-sheet-overlay easy-modal-overlay-in fixed inset-0 z-[96] flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`${item.name} 正文预览`}
      data-testid="skill-preview-modal"
    >
      <button type="button" className="absolute inset-0 bg-black/60 backdrop-blur-sm" aria-label="关闭技能预览" onClick={close} />
      <div
        ref={panelRef}
        tabIndex={-1}
        className="mobius-sheet-panel easy-modal-panel-in relative flex h-[min(720px,calc(100vh-32px))] w-[min(720px,calc(100vw-32px))] flex-col overflow-hidden rounded-2xl shadow-2xl outline-none"
        style={{ background: 'var(--modal-bg)', border: '1px solid var(--border-color)' }}
        onClick={event => event.stopPropagation()}
        onMouseDown={event => event.stopPropagation()}
      >
        <header className="flex flex-shrink-0 items-start gap-2 border-b px-4 py-3" style={{ borderColor: 'var(--border-color)' }}>
          <FileText className="mt-0.5 h-4 w-4 flex-shrink-0" style={{ color: 'var(--accent-primary)' }} />
          <div className="min-w-0 flex-1">
            <h3 className="truncate text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>{item.name}</h3>
            <p className="mt-0.5 line-clamp-2 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-secondary)' }}>
              {item.scope ? `${SCOPE_LABEL[item.scope] || item.scope} · ` : ''}
              {item.description || '未填写描述'}
            </p>
          </div>
          <button
            type="button"
            onClick={close}
            aria-label="关闭技能预览"
            title="关闭"
            className="inline-flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-lg border transition-colors hover:bg-[var(--bg-card-hover)] sm:h-7 sm:w-7"
            style={{ borderColor: 'var(--border-color)', color: 'var(--text-secondary)' }}
          >
            <X className="h-4 w-4" />
          </button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {loading ? (
            <div className="flex items-center gap-2 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>
              <Loader2 className="h-4 w-4 animate-spin" /> 正在读取正文…
            </div>
          ) : error ? (
            <div className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-danger)' }}>{error}</div>
          ) : (
            <pre
              className="whitespace-pre-wrap break-words font-mono text-[length:var(--fs-sm)] leading-relaxed"
              style={{ color: 'var(--text-primary)' }}
            >{body}</pre>
          )}
        </div>
        <footer className="flex flex-shrink-0 justify-end border-t px-4 py-3" style={{ borderColor: 'var(--border-color)' }}>
          <button type="button" onClick={close} className="h-11 rounded-lg px-4 text-[length:var(--fs-md)] font-medium btn-primary sm:h-8">
            完成
          </button>
        </footer>
      </div>
    </div>,
    document.body,
  )
}
