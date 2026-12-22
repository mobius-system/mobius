/**
 * SkillMetaBadges —— 技能「实现细则」徽标行.
 *
 * 把 SKILL.md frontmatter 的 allowed-tools / compatibility / license 渲染成一行徽标,
 * 让「它怎么干」不靠读正文也能一眼看到. 欢迎页 Quick Picker 与完整面板共用.
 *
 * 与 SkillPreviewModal 分工: 徽标是「一眼可见的摘要」, 预览弹窗是「读全文」.
 */
import { Wrench } from 'lucide-react'

export type SkillMeta = {
  allowed_tools?: string
  compatibility?: string
  license?: string
}

/** "Read Write Bash(Read) Edit" → ["Read","Write","Bash","Edit"] */
function splitTools(raw: string | undefined): string[] {
  return (raw || '')
    .split(/[\s,]+/)
    .map(t => t.trim().replace(/\(.*?\)\s*$/, ''))
    .filter(Boolean)
}

export function SkillMetaBadges({ meta, compat = true, className }: {
  meta?: SkillMeta | null
  /** 是否渲染 compatibility 徽标 (详情面板会单独整行展示, 可传 false) */
  compat?: boolean
  className?: string
}) {
  if (!meta) return null
  const tools = splitTools(meta.allowed_tools)
  const license = (meta.license || '').trim()
  const compatibility = (meta.compatibility || '').trim()
  if (!tools.length && !license && !(compat && compatibility)) return null
  return (
    <div className={`flex flex-wrap items-center gap-1 ${className || ''}`}>
      {tools.map(t => (
        <span
          key={t}
          className="rounded px-1 py-px font-mono text-[length:var(--fs-2xs)]"
          style={{ background: 'color-mix(in srgb, var(--accent-primary) 12%, transparent)', color: 'var(--accent-primary)' }}
        >
          {t}
        </span>
      ))}
      {compat && compatibility && (
        <span
          className="inline-flex min-w-0 items-center gap-0.5 rounded px-1 py-px text-[length:var(--fs-2xs)]"
          style={{ background: 'var(--bg-card-hover)', color: 'var(--text-muted)' }}
          title={compatibility}
        >
          <Wrench className="h-2.5 w-2.5 flex-shrink-0" strokeWidth={2} />
          <span className="truncate">{compatibility}</span>
        </span>
      )}
      {license && (
        <span
          className="rounded px-1 py-px text-[length:var(--fs-2xs)]"
          style={{ background: 'var(--bg-card-hover)', color: 'var(--text-muted)' }}
          title={`License: ${license}`}
        >
          {license}
        </span>
      )}
    </div>
  )
}
