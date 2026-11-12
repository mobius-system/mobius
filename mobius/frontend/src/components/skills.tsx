import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AlertCircle, ChevronDown, ChevronRight, Copy, Eye, Loader2, Lock, Package, Store, Trash2, Upload, X } from 'lucide-react'
import { api } from '../store'
import { closeMobileSheet } from '../services/mobile-sheet'
import { MARKET_TONE_STYLE, skillMarketBadge, uninstallSkillMarketSuite } from '../services/skill-market'
import { ContextAccessModal } from './context-access'
import { MoveScopeModal } from './modals'
import { CopyFromCatalogModal } from './copy-catalog'
import { HelpHint } from './project-page/help-hint'
// 市场面板按需加载: 技能管理在极简模式/用户中心/项目设置都会出现, 不能把市场整包带进首屏.
const SkillMarketModal = lazy(() => import('./skill-market-panel').then(module => ({ default: module.SkillMarketModal })))
const SkillPublishDialog = lazy(() => import('./skill-publish-dialog').then(module => ({ default: module.SkillPublishDialog })))

// =====================================================================
// normalizeGithubSkillInput — 把用户从网站/文档直接复制的"安装命令"或"仓库 URL"
// 净化成 skills CLI 能接受的 package 标识 (owner/repo 或 owner/repo@skill-name).
// 兼容常见复制形态:
//   - shell 命令前缀: `npx skills add ...` / `npm install ...` / `yarn add ...` / `git clone ...`
//   - URL: `https://github.com/owner/repo[.git]` / `git@github.com:owner/repo.git`
//   - 子路径: `.../tree/<branch>/skills/<name>`  ->  owner/repo@<name>
//   - 参数: `--skill <name>` 转成 `@<name>`; 其他 `--xxx` 直接剥离
// 输入已是干净 owner/repo 时原样返回; 无法提取返回 ''.
// 例: `npx skills add https://github.com/anthropics/skills --skill frontend-design`
//   -> `anthropics/skills@frontend-design`
// =====================================================================
export function normalizeGithubSkillInput(raw: string): string {
  let s = (raw || '').trim()
  if (!s) return ''
  // 1. 提取 --skill <name> / --skill=<name> (skills CLI 指定仓库内某个 skill)
  let skillFlag = ''
  const mSkill = s.match(/(?:^|\s)--skill[=\s]+([A-Za-z0-9][\w.-]*)/)
  if (mSkill) skillFlag = mSkill[1]
  // 2. 剥离所有 --xxx[=yyy] 参数
  s = s.replace(/(\s|^)--[A-Za-z][\w-]*(=\S+)?/g, ' ').trim()
  // 3. 取第一个非命令关键词的 token 作为 source (跳过 npx/npm/add/git/clone 等)
  const CMD = new Set(['npx', 'npm', 'yarn', 'pnpm', 'bun', 'dlx', 'skills', 'add', 'install', 'i', 'git', 'clone', 'run', '--yes'])
  let pkg = ''
  for (const t of s.split(/\s+/).filter(Boolean)) {
    if (CMD.has(t.toLowerCase())) continue
    pkg = t; break
  }
  if (!pkg) pkg = s
  if (!pkg) return ''
  // 4. 去 scheme / git@host: / github host / query-string / .git 后缀 / 尾斜杠
  pkg = pkg.replace(/^(https?:\/\/|git:\/\/|ssh:\/\/|file:\/\/)/i, '')
  pkg = pkg.replace(/^git@[^:/]+:/i, '')
  pkg = pkg.replace(/^(www\.)?github\.com\//i, '')
  pkg = pkg.replace(/^(raw|codeload)\.githubusercontent\.com\//i, '')
  pkg = pkg.split(/[?#]/)[0]
  pkg = pkg.replace(/\.git$/i, '')
  pkg = pkg.replace(/\/+$/, '')
  // 5. /tree/<branch>/<path> 子路径 -> owner/repo, 末段作 skill 名
  const mTree = pkg.match(/^([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\/tree\/[^/]+\/(.+)$/)
  if (mTree) {
    pkg = mTree[1]
    if (!skillFlag) {
      const last = (mTree[2].split('/').filter(Boolean).pop() || '').replace(/\.\w+$/, '')
      if (last) skillFlag = last
    }
  } else {
    // 6. 只保留 owner/repo (前两段), 超出截断 (防 /blob/... 之类多余路径)
    const segs = pkg.split('/')
    if (segs.length > 2) pkg = `${segs[0]}/${segs[1]}`
  }
  // 7. 拼 --skill -> @skill
  if (skillFlag) pkg = `${pkg.split('@')[0]}@${skillFlag}`
  // 8. 终检: 必须形如 owner/repo[@skill]; 否则从原串兜底抠一个出来
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(@[A-Za-z0-9._-]+)?$/.test(pkg)) {
    const m = (raw || '').match(/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)(?:@([A-Za-z0-9._-]+))?/)
    return m ? (m[2] ? `${m[1]}@${m[2]}` : m[1]) : ''
  }
  return pkg
}

// =====================================================================
// SkillsManager — 用户级 / 项目级 Skill 管理
// 存储: protected_data/skills/user=<userId>/{default_project|project=<projectId>}/<skill-dir>/SKILL.md
// 添加: 输入 skill 标识符, 后端在对应目录执行 `npx --yes skills add <name>`
// =====================================================================
export function SkillsManager({ scope, projectId, onOpenMarket }: { scope: 'user' | 'project'; projectId?: string; onOpenMarket?: () => void }) {
  const [skills, setSkills] = useState<any[]>([])
  const [loading, setLoading] = useState(true)
  const [adding, setAdding] = useState(false)
  const [addMode, setAddMode] = useState<'manual' | 'github' | 'local'>('manual')
  const [skillName, setSkillName] = useState('')
  const [manualName, setManualName] = useState('')
  const [manualDescription, setManualDescription] = useState('')
  const [manualBody, setManualBody] = useState('')
  const [localPath, setLocalPath] = useState('')
  const [importInfo, setImportInfo] = useState('')
  const [err, setErr] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [viewing, setViewing] = useState<any | null>(null)
  const [moving, setMoving] = useState<any | null>(null)
  const [accessing, setAccessing] = useState<any | null>(null)
  const [copyOpen, setCopyOpen] = useState(false)
  const [marketOpen, setMarketOpen] = useState(false)
  const [publishingSkill, setPublishingSkill] = useState<any | null>(null)
  // 套件成员删除: 让用户选择「仅删这一个」还是「卸载整个套件」.
  const [suiteDeleteSkill, setSuiteDeleteSkill] = useState<any | null>(null)
  const [suiteDeleteBusy, setSuiteDeleteBusy] = useState(false)
  const [suiteDeleteError, setSuiteDeleteError] = useState('')
  // 套件成员在列表里折叠到套件头下, 默认展开.
  const [collapsedSuites, setCollapsedSuites] = useState<Set<string>>(new Set())
  const openMarket = useCallback(() => {
    if (onOpenMarket) onOpenMarket()
    else setMarketOpen(true)
  }, [onOpenMarket])
  const [fileImporting, setFileImporting] = useState(false)
  const [fileImportInfo, setFileImportInfo] = useState('')
  const skillFileInputRef = useRef<HTMLInputElement | null>(null)

  const baseUrl = scope === 'user' ? '/api/skills' : `/api/projects/${projectId}/skills`
  const refresh = useCallback(() => {
    setLoading(true)
    api(baseUrl).then((arr: any[]) => { setSkills(Array.isArray(arr) ? arr : []); setLoading(false) })
      .catch(() => { setSkills([]); setLoading(false) })
  }, [baseUrl])

  useEffect(() => { refresh() }, [refresh])

  const closeAdd = () => {
    setAdding(false); setSkillName(''); setManualName(''); setManualDescription(''); setManualBody(''); setLocalPath(''); setErr(''); setImportInfo('')
  }

  const yamlScalar = (value: string) => {
    const oneLine = String(value || '').replace(/\r?\n/g, ' ').trim()
    return `"${oneLine.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
  }

  const safeFilenamePart = (value: string) => {
    const cleaned = value.trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
    return cleaned || 'custom-skill'
  }

  const buildManualSkillMarkdown = () => {
    const raw = manualBody.replace(/\r\n/g, '\n')
    if (/^\s*---\s*\n/.test(raw)) return raw
    const frontmatter = ['---', `name: ${yamlScalar(manualName)}`]
    if (manualDescription.trim()) frontmatter.push(`description: ${yamlScalar(manualDescription)}`)
    frontmatter.push('---', '')
    return frontmatter.join('\n') + raw
  }

  const submitManualSkill = async () => {
    const name = manualName.trim()
    if (!name) { setErr('Skill 名称不能为空'); return }
    if (!manualBody.trim()) { setErr('Skill 内容不能为空'); return }
    setErr(''); setImportInfo(''); setSubmitting(true)
    try {
      const r: any = await api(`${baseUrl}/import-file`, {
        method: 'POST',
        body: JSON.stringify({
          name,
          content: buildManualSkillMarkdown(),
          filename: `${safeFilenamePart(name)}.md`,
        }),
      })
      const imported = Array.isArray(r?.skills) ? r.skills : []
      const skipped = Array.isArray(r?.skipped) ? r.skipped : []
      refresh()
      if (skipped.length > 0) {
        setImportInfo(
          `已处理 ${imported.length} 个: ${imported.map((s: any) => s.name).join(', ') || '无'}\n` +
          `跳过 ${skipped.length} 个: ${skipped.map((s: any) => `${s.name} (${s.reason})`).join('; ')}`
        )
      } else {
        closeAdd()
      }
    } catch (e: any) {
      setErr(e?.message || '创建失败')
    } finally {
      setSubmitting(false)
    }
  }

  const submitInstall = async () => {
    const name = skillName.trim()
    if (!name) { setErr('skill 名称不能为空'); return }
    setErr(''); setImportInfo(''); setSubmitting(true)
    try {
      await api(baseUrl, { method: 'POST', body: JSON.stringify({ name }) })
      closeAdd(); refresh()
    } catch (e: any) {
      setErr(e?.message || '安装失败')
    } finally {
      setSubmitting(false)
    }
  }

  const submitImportLocal = async () => {
    const p = localPath.trim()
    if (!p) { setErr('请输入 skill 的服务器绝对路径'); return }
    setErr(''); setImportInfo(''); setSubmitting(true)
    try {
      const r: any = await api(`${baseUrl}/import-local`, { method: 'POST', body: JSON.stringify({ path: p }) })
      const imported = Array.isArray(r?.skills) ? r.skills : []
      const skipped = Array.isArray(r?.skipped) ? r.skipped : []
      if (skipped.length > 0) {
        // 部分成功: 留在面板里展示结果, 不关闭
        setImportInfo(
          `已导入 ${imported.length} 个: ${imported.map((s: any) => s.name).join(', ') || '无'}\n` +
          `跳过 ${skipped.length} 个: ${skipped.map((s: any) => `${s.name} (${s.reason})`).join('; ')}`
        )
        setLocalPath('')
        refresh()
      } else {
        closeAdd(); refresh()
      }
    } catch (e: any) {
      setErr(e?.message || '导入失败')
    } finally {
      setSubmitting(false)
    }
  }

  const uploadSkillFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || (scope === 'project' && !projectId)) return
    setFileImporting(true)
    setFileImportInfo('')
    setErr('')
    try {
      const formData = new FormData()
      formData.append('file', file)
      const r: any = await api(`${baseUrl}/import-file`, {
        method: 'POST',
        body: formData,
      })
      const imported = Array.isArray(r?.skills) ? r.skills : []
      const skipped = Array.isArray(r?.skipped) ? r.skipped : []
      setFileImportInfo(
        `已处理 ${imported.length} 个: ${imported.map((s: any) => s.name).join(', ') || '无'}` +
        (skipped.length ? `；跳过 ${skipped.length} 个: ${skipped.map((s: any) => `${s.name} (${s.reason})`).join('; ')}` : '') +
        '。也可以从 GitHub 包安装、用本地绝对路径导入，或复制已有 Skill。'
      )
      refresh()
    } catch (e: any) {
      setFileImportInfo(e?.message || '上传导入失败')
    } finally {
      setFileImporting(false)
    }
  }

  /** 技能所属的套件列表 (sidecar 的 suite/suites). */
  const suitesOfSkill = (skill: any) => {
    const market = skill?.market
    const list = Array.isArray(market?.suites) && market.suites.length > 0
      ? market.suites
      : (market?.suite ? [market.suite] : [])
    return list.filter((suite: any) => suite && suite.slug)
  }

  const deleteSkillOnly = async (skill: any) => {
    setSuiteDeleteBusy(true)
    setSuiteDeleteError('')
    try {
      await api(`${baseUrl}/${skill.id}`, { method: 'DELETE' })
      setSuiteDeleteSkill(null)
      refresh()
    } catch (e: any) {
      setSuiteDeleteError(e?.message || '删除失败')
    } finally {
      setSuiteDeleteBusy(false)
    }
  }

  const uninstallSuiteFromSkill = async (suite: any) => {
    setSuiteDeleteBusy(true)
    setSuiteDeleteError('')
    try {
      const result = await uninstallSkillMarketSuite(String(suite.slug))
      setSuiteDeleteSkill(null)
      refresh()
      alert(`已卸载套件「${suite.name || suite.slug}」，删除 ${result?.removed ?? 0} 个技能`)
    } catch (e: any) {
      setSuiteDeleteError(e?.message || '卸载套件失败')
    } finally {
      setSuiteDeleteBusy(false)
    }
  }

  const handleDelete = async (skill: any) => {
    const suites = suitesOfSkill(skill)
    if (suites.length > 0) {
      setSuiteDeleteError('')
      setSuiteDeleteSkill(skill)
      return
    }
    if (!confirm('确定删除该 skill? (会移除其 SKILL.md 所在目录)')) return
    try { await api(`${baseUrl}/${skill.id}`, { method: 'DELETE' }); refresh() } catch (e: any) { alert(e?.message || '删除失败') }
  }

  const title = scope === 'user' ? '用户级 Skill' : '项目级 Skill'
  const desc = scope === 'user'
    ? '可直接写入或粘贴 SKILL.md 内容，也可上传 .md / skill 压缩包，或从 GitHub 包安装。这些 Skill 在你创建的所有任务中默认可用'
    : '可直接写入或粘贴 SKILL.md 内容，也可上传 .md / skill 压缩包，或从 GitHub 包安装。只对本项目下后续创建的会话默认可用；已有会话已固定快照，不会自动补入。'
  const managerTour = scope === 'user' ? 'user-skill-manager' : 'project-skill-manager'
  const copyTour = scope === 'user' ? 'user-skill-copy' : 'project-skill-copy'
  const addTour = scope === 'user' ? 'user-skill-add' : 'project-skill-add'
  const visibilityLabel = (value: any, itemScope: string) => {
    if (value === 'inherit') return itemScope === 'project' ? '继承项目' : '仅自己'
    if (value === 'team') return '同组'
    if (value === 'public') return '公开'
    if (value === 'allowlist') return '指定用户'
    return '仅自己'
  }

  // 套件成员折叠到套件头下, 作为一级分组展示; 本地/非套件技能保持平铺.
  type SkillGroup = { key: string; suite: any | null; skills: any[] }
  const skillGroups = useMemo<SkillGroup[]>(() => {
    const groups: SkillGroup[] = []
    const suiteMap = new Map<string, SkillGroup>()
    for (const sk of skills) {
      const suite = sk?.market?.suite
        || (Array.isArray(sk?.market?.suites) && sk.market.suites.length > 0 ? sk.market.suites[0] : null)
      if (suite?.slug) {
        let group = suiteMap.get(suite.slug)
        if (!group) {
          group = { key: `suite:${suite.slug}`, suite, skills: [] }
          suiteMap.set(suite.slug, group)
          groups.push(group)
        }
        group.skills.push(sk)
      } else {
        groups.push({ key: `skill:${sk.id}`, suite: null, skills: [sk] })
      }
    }
    return groups
  }, [skills])

  const suiteCount = skillGroups.filter(group => group.suite).length

  const toggleSuite = (slug: string) => {
    setCollapsedSuites(previous => {
      const next = new Set(previous)
      if (next.has(slug)) next.delete(slug)
      else next.add(slug)
      return next
    })
  }

  const renderSkillRow = (sk: any, nested = false) => {
    const badge = skillMarketBadge(sk.market)
    const suitePath = String(sk.market?.suite?.path || '')
    const folder = suitePath.includes('/') ? suitePath.slice(0, suitePath.lastIndexOf('/')) : ''
    return (
      <div
        key={sk.id}
        data-testid={`skill-row-${sk.id}`}
        className={`group/skill flex items-start gap-3 py-2.5 pr-1 transition-colors hover:bg-[var(--bg-card-hover)] ${nested ? 'pl-10 skill-row--suite-member' : 'pl-1'}`}
      >
        <span
          className={`mt-[7px] h-1.5 w-1.5 flex-shrink-0 rounded-full ${nested ? 'bg-[#a855f7]' : 'bg-[var(--text-muted)]'}`}
          aria-hidden="true"
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0 truncate text-[length:var(--fs-md)] font-medium" style={{ color: 'var(--text-primary)' }}>{sk.name}</span>
            {nested && folder && (
              <span className="shrink-0 rounded px-1.5 py-0.5 text-[length:var(--fs-2xs)]" style={MARKET_TONE_STYLE.muted} title={suitePath}>{folder}</span>
            )}
            {!nested && badge && (
              <span
                className="shrink-0 rounded px-1.5 py-0.5 text-[length:var(--fs-2xs)]"
                style={MARKET_TONE_STYLE[badge.tone]}
                title={sk.market?.submission_error || undefined}
              >{badge.label}</span>
            )}
            {!nested && !badge && sk.scope !== 'builtin' && (
              <span className="shrink-0 rounded px-1.5 py-0.5 text-[length:var(--fs-2xs)]" style={MARKET_TONE_STYLE.muted}>未发布</span>
            )}
            <span className="text-[length:var(--fs-2xs)]" style={{ color: 'var(--text-muted)' }}>
              {visibilityLabel(sk.visibility, sk.scope)}{typeof sk.body_length === 'number' ? ` · ${sk.body_length} 字符` : ''}
            </span>
          </div>
          {sk.description && (
            <p className="mt-0.5 line-clamp-2 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-secondary)' }}>{sk.description}</p>
          )}
        </div>
        <div className="flex flex-shrink-0 items-center gap-0.5 pt-0.5 transition-opacity md:opacity-40 md:group-hover/skill:opacity-100 md:group-focus-within/skill:opacity-100">
          <button onClick={() => setViewing(sk)} title="查看 SKILL.md" aria-label={`查看 ${sk.name}`}
            className="inline-flex h-6 w-6 items-center justify-center rounded-md transition-colors hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-muted)' }}>
            <Eye className="w-3.5 h-3.5" />
          </button>
          {sk.can_manage && scope !== 'project' && (
            <button onClick={() => setAccessing(sk)} title="设置可见性和指定用户" aria-label={`设置 ${sk.name} 的可见性`}
              className="hidden h-6 w-6 items-center justify-center rounded-md transition-colors hover:bg-[var(--bg-hover)] sm:inline-flex"
              style={{ color: 'var(--text-muted)' }}>
              <Lock className="w-3.5 h-3.5" />
            </button>
          )}
          {scope === 'user' && sk.can_manage && (
            <button onClick={() => setPublishingSkill(sk)} title="发布到技能市场" aria-label={`发布 ${sk.name}`}
              data-testid="skill-publish-entry"
              className="inline-flex h-6 w-6 items-center justify-center rounded-md transition-colors hover:bg-emerald-500/10 hover:text-emerald-400"
              style={{ color: 'var(--text-muted)' }}>
              <Store className="w-3.5 h-3.5" />
            </button>
          )}
          <button onClick={() => setMoving(sk)} title={scope === 'user' ? '复制到项目级' : '复制到我的 / 其他项目'} aria-label={`复制 ${sk.name}`}
            className="hidden h-6 w-6 items-center justify-center rounded-md transition-colors hover:bg-[var(--bg-hover)] sm:inline-flex"
            style={{ color: 'var(--text-muted)' }}>
            <Copy className="w-3.5 h-3.5" />
          </button>
          <button onClick={() => handleDelete(sk)} title="移除" aria-label={`删除 ${sk.name}`}
            className="inline-flex h-6 w-6 items-center justify-center rounded-md transition-colors hover:bg-red-500/10 hover:text-red-400"
            style={{ color: 'var(--text-muted)' }}>
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    )
  }

  return (
    <div data-tour={managerTour} className="bg-[var(--bg-card)] border border-[var(--border-color)] rounded-xl p-4">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <h3 className="text-[length:var(--fs-lg)] font-semibold whitespace-nowrap flex-shrink-0" style={{ color: 'var(--text-primary)' }}>{title}</h3>
          <HelpHint text={desc} />
          {skills.length > 0 && (
            <span className="whitespace-nowrap text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>
              {skills.length} 个技能{suiteCount > 0 ? ` · ${suiteCount} 个套件` : ''}
            </span>
          )}
        </div>
        <div className="flex min-w-0 flex-wrap justify-end gap-1">
          <input
            ref={skillFileInputRef}
            type="file"
            accept=".md,.markdown,.zip,.tar,.tar.gz,.tgz,.tbz,.tbz2,.tar.bz2,.txz,.tar.xz,text/markdown,application/zip,application/x-tar,application/gzip"
            className="hidden"
            onChange={uploadSkillFile}
          />
          <button
            onClick={() => skillFileInputRef.current?.click()}
            disabled={fileImporting || (scope === 'project' && !projectId)}
            data-tour={scope === 'user' ? 'user-skill-upload-file' : 'project-skill-upload-file'}
            className="text-[length:var(--fs-xs)] px-1.5 py-1 rounded bg-sky-500/15 text-sky-400 hover:bg-sky-500/25 border border-sky-500/20 transition-colors whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed inline-flex items-center gap-1"
            title="上传本地 .md 或 skill 压缩包并导入为 Skill, 上限 1GB">
            <Upload className="w-3 h-3" strokeWidth={1.8} />
            {fileImporting ? '上传中...' : '上传文件'}
          </button>
          <button onClick={openMarket}
            data-tour="skill-market"
            className="text-[length:var(--fs-xs)] px-1.5 py-1 rounded bg-emerald-500/15 text-emerald-400 hover:bg-emerald-500/25 border border-emerald-500/20 transition-colors whitespace-nowrap inline-flex items-center gap-1"
            title="浏览 MedBuddy 技能市场并导入技能">
            <Store className="w-3 h-3" strokeWidth={1.8} />
            技能市场
          </button>
          <button onClick={() => setCopyOpen(true)}
            data-tour={copyTour}
            className="text-[length:var(--fs-xs)] px-1.5 py-1 rounded bg-violet-500/15 text-violet-400 hover:bg-violet-500/25 border border-violet-500/20 transition-colors whitespace-nowrap"
            title="浏览其他用户/项目的 skill 并复制到这里">
            复制
          </button>
          <button onClick={() => setAdding(true)}
            data-tour={addTour}
            className="text-[length:var(--fs-xs)] px-1.5 py-1 rounded bg-blue-500/15 text-blue-400 hover:bg-blue-500/25 border border-blue-500/20 transition-colors whitespace-nowrap">
            添加
          </button>
        </div>
      </div>
      {/* <p className="text-[length:var(--fs-md)] mb-4" style={{ color: 'var(--text-muted)' }}>{desc}</p> */}
      {fileImportInfo && (
        <pre className="text-[length:var(--fs-sm)] text-amber-400 mb-3 whitespace-pre-wrap break-all max-h-24 overflow-auto">{fileImportInfo}</pre>
      )}

      {adding && (
        <div data-tour="skill-add-panel" className="mb-4 p-3 rounded-lg border" style={{ background: 'var(--input-bg)', borderColor: 'var(--input-border)' }}>
          <div className="mb-3 flex flex-wrap items-center gap-1">
            {([['manual', '直接编辑/粘贴'], ['github', 'Github 包'], ['local', '本地绝对路径']] as const).map(([m, label]) => (
              <button key={m} onClick={() => { setAddMode(m); setErr(''); setImportInfo('') }} disabled={submitting}
                data-tour={m === 'manual' ? 'skill-add-manual-tab' : m === 'github' ? 'skill-add-github-tab' : 'skill-add-local-tab'}
                className="text-[length:var(--fs-sm)] px-2.5 py-1 rounded border transition-colors disabled:opacity-40"
                style={addMode === m
                  ? { background: 'var(--accent, #3b82f6)', color: '#fff', borderColor: 'transparent' }
                  : { color: 'var(--text-muted)', borderColor: 'var(--input-border)' }}>
                {label}
              </button>
            ))}
            <button type="button" onClick={openMarket} className="ml-auto text-[length:var(--fs-sm)] text-emerald-400 hover:underline" data-testid="skill-add-market-import">
              从技能市场导入
            </button>
          </div>

          {addMode === 'manual' ? (
            <>
              <div>
                <label className="text-[length:var(--fs-sm)] mb-1 block" style={{ color: 'var(--text-muted)' }}>
                  Skill 名称 (必填, 用于列表和目录名)
                </label>
                <input autoFocus value={manualName}
                  onChange={e => { setManualName(e.target.value); setErr(''); setImportInfo('') }}
                  data-tour="skill-add-manual-name-input"
                  placeholder="例: playwright-debugging"
                  disabled={submitting}
                  className="w-full px-2.5 py-1.5 rounded text-[length:var(--fs-md)] font-mono mb-2 focus:outline-none focus:border-blue-500/30 disabled:opacity-40"
                  style={{ background: 'var(--bg-primary)', border: '1px solid var(--input-border)', color: 'var(--text-primary)' }} />
              </div>
              <div>
                <label className="text-[length:var(--fs-sm)] mb-1 block" style={{ color: 'var(--text-muted)' }}>
                  简短说明 (选填)
                </label>
                <input value={manualDescription}
                  onChange={e => { setManualDescription(e.target.value); setErr(''); setImportInfo('') }}
                  data-tour="skill-add-manual-description-input"
                  placeholder="例: 调试前端页面时使用 Playwright 截图和控制台日志"
                  disabled={submitting}
                  className="w-full px-2.5 py-1.5 rounded text-[length:var(--fs-md)] mb-2 focus:outline-none focus:border-blue-500/30 disabled:opacity-40"
                  style={{ background: 'var(--bg-primary)', border: '1px solid var(--input-border)', color: 'var(--text-primary)' }} />
              </div>
              <div>
                <label className="text-[length:var(--fs-sm)] mb-1 block" style={{ color: 'var(--text-muted)' }}>
                  Skill 内容 (Markdown，可直接粘贴完整 SKILL.md；没有 frontmatter 时会自动补上名称和说明)
                </label>
                <textarea value={manualBody}
                  onChange={e => { setManualBody(e.target.value); setErr(''); setImportInfo('') }}
                  data-tour="skill-add-manual-body-input"
                  placeholder={'写清这个 Skill 适合什么时候使用、执行步骤、注意事项。也可以直接粘贴已有 SKILL.md 内容。'}
                  disabled={submitting}
                  rows={12}
                  className="w-full px-2.5 py-2 rounded text-[length:var(--fs-md)] font-mono leading-relaxed mb-2 focus:outline-none focus:border-blue-500/30 disabled:opacity-40 resize-y"
                  style={{ background: 'var(--bg-primary)', border: '1px solid var(--input-border)', color: 'var(--text-primary)' }} />
              </div>
            </>
          ) : addMode === 'github' ? (
            <>
              <label className="text-[length:var(--fs-sm)] mb-1 block" style={{ color: 'var(--text-muted)' }}>
                Skill 包标识 (将作为 <code>npx --yes skills add &lt;package&gt;</code> 参数; 格式 <code>owner/repo</code> 或 <code>owner/repo@skill-name</code>)
              </label>
              <input autoFocus value={skillName}
                onChange={e => {
                  const raw = e.target.value
                  const clean = normalizeGithubSkillInput(raw)
                  if (clean && clean !== raw.trim()) {
                    setSkillName(clean)
                    setImportInfo(`已从粘贴的命令 / URL 自动提取为: ${clean}`)
                  } else {
                    setSkillName(raw)
                    setImportInfo('')
                  }
                  setErr('')
                }}
                onKeyDown={e => { if (e.key === 'Enter' && !submitting) submitInstall() }}
                data-tour="skill-add-package-input"
                placeholder="可直接粘贴安装命令或 GitHub URL (自动提取); 例: owner/repo 或 owner/repo@skill-name"
                disabled={submitting}
                className="w-full px-2.5 py-1.5 rounded text-[length:var(--fs-md)] font-mono mb-1 focus:outline-none focus:border-blue-500/30 disabled:opacity-40"
                style={{ background: 'var(--bg-primary)', border: '1px solid var(--input-border)', color: 'var(--text-primary)' }} />
              <div className="text-[length:var(--fs-xs)] mb-2 leading-snug" style={{ color: 'var(--text-muted)' }}>
                后端执行 <code className="font-mono">npx skills add</code> 从 GitHub 拉取 (耗时较长, 最长 120s). 若本机无法直连 GitHub 会失败, 可改用「直接编辑/粘贴」或「上传文件」.
              </div>
            </>
          ) : (
            <>
              <label className="text-[length:var(--fs-sm)] mb-1 block" style={{ color: 'var(--text-muted)' }}>
                服务器本地绝对路径 — 可指向 <code>含 SKILL.md 的目录</code> / <code>.md 文件</code> / <code>skill 压缩包</code> / <code>含多个 skill 子目录的父目录</code> (批量导入)。压缩包或目录上限 1GB; 复制为快照, 与源解耦。
              </label>
              <input autoFocus value={localPath}
                onChange={e => { setLocalPath(e.target.value); setErr(''); setImportInfo('') }}
                onKeyDown={e => { if (e.key === 'Enter' && !submitting) submitImportLocal() }}
                data-tour="skill-add-local-input"
                placeholder="例: /home/alice/my-skills/awesome-skill"
                disabled={submitting}
                className="w-full px-2.5 py-1.5 rounded text-[length:var(--fs-md)] font-mono mb-2 focus:outline-none focus:border-blue-500/30 disabled:opacity-40"
                style={{ background: 'var(--bg-primary)', border: '1px solid var(--input-border)', color: 'var(--text-primary)' }} />
            </>
          )}

          {err && <pre className="text-[length:var(--fs-sm)] text-red-400 mb-2 whitespace-pre-wrap break-all max-h-40 overflow-auto">{err}</pre>}
          {importInfo && <pre className="text-[length:var(--fs-sm)] text-amber-400 mb-2 whitespace-pre-wrap break-all max-h-40 overflow-auto">{importInfo}</pre>}
          <div className="flex gap-2">
            {addMode === 'manual' ? (
              <button onClick={submitManualSkill} disabled={submitting || !manualName.trim() || !manualBody.trim()}
                className="h-7 px-3 text-[length:var(--fs-sm)] rounded btn-primary transition-colors disabled:opacity-40">
                {submitting ? '创建中...' : '创建 Skill'}
              </button>
            ) : addMode === 'github' ? (
              <button onClick={submitInstall} disabled={submitting || !skillName.trim()}
                className="h-7 px-3 text-[length:var(--fs-sm)] rounded btn-primary transition-colors disabled:opacity-40">
                {submitting ? '安装中... (npx 可能耗时)' : '安装'}
              </button>
            ) : (
              <button onClick={submitImportLocal} disabled={submitting || !localPath.trim()}
                className="h-7 px-3 text-[length:var(--fs-sm)] rounded btn-primary transition-colors disabled:opacity-40">
                {submitting ? '导入中...' : '导入'}
              </button>
            )}
            <button onClick={closeAdd} disabled={submitting}
              className="h-7 px-3 text-[length:var(--fs-sm)] rounded border disabled:opacity-40"
              style={{ color: 'var(--text-muted)', borderColor: 'var(--input-border)' }}>取消</button>
          </div>
        </div>
      )}

      {loading ? (
        <div className="text-[length:var(--fs-md)] py-4 text-center" style={{ color: 'var(--text-muted)' }}>加载中...</div>
      ) : skills.length === 0 ? (
        <div className="text-[length:var(--fs-md)] py-4 text-center" style={{ color: 'var(--text-muted)' }}>暂无 skill, 点击右上角添加</div>
      ) : (
        <div className="space-y-2">
          {skillGroups.map((group, groupIndex) => {
            const collapsed = group.suite ? collapsedSuites.has(group.suite.slug) : false
            return (
              <div
                key={group.key}
                className={groupIndex > 0 ? 'border-t' : undefined}
                style={groupIndex > 0 ? { borderColor: 'var(--border-color)' } : undefined}
              >
                {group.suite ? (
                  <>
                    <button
                      type="button"
                      onClick={() => toggleSuite(group.suite.slug)}
                      data-testid={`suite-group-${group.suite.slug}`}
                      aria-expanded={!collapsed}
                      className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left transition-colors hover:bg-[var(--bg-card-hover)]"
                      style={{ background: 'color-mix(in srgb, #a855f7 7%, transparent)' }}
                    >
                      <span className="flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-lg" style={{ background: 'rgba(168,85,247,.14)', color: '#c084fc' }}>
                        <Package className="h-3.5 w-3.5" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          <span className="truncate text-[length:var(--fs-md)] font-semibold" style={{ color: 'var(--text-primary)' }}>{group.suite.name || group.suite.slug}</span>
                          <span className="shrink-0 rounded px-1.5 py-0.5 text-[length:var(--fs-2xs)] font-medium" style={{ color: '#c084fc', background: 'rgba(168,85,247,.16)' }}>套件</span>
                          <span className="text-[length:var(--fs-2xs)]" style={{ color: 'var(--text-muted)' }}>v{group.suite.version || ''}</span>
                        </span>
                        <span className="text-[length:var(--fs-xs)]" style={{ color: 'var(--text-muted)' }}>
                          {group.skills.length} 个技能 · {collapsed ? '已收起' : '点击收起'}
                        </span>
                      </span>
                      <span className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-md" style={{ color: 'var(--text-muted)' }}>
                        {collapsed ? <ChevronRight className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                      </span>
                    </button>
                    {!collapsed && (
                      <div className="pb-1" style={{ borderTop: '1px solid var(--border-color)' }}>
                        {group.skills.map((sk, memberIndex) => (
                          <div
                            key={sk.id}
                            className={memberIndex > 0 ? 'border-t' : undefined}
                            style={memberIndex > 0 ? { borderColor: 'var(--border-color)' } : undefined}
                          >
                            {renderSkillRow(sk, true)}
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                ) : (
                  group.skills.map(sk => renderSkillRow(sk, false))
                )}
              </div>
            )
          })}
        </div>
      )}

      {viewing && <SkillBodyViewer baseUrl={baseUrl} skillId={viewing.id} title={viewing.name} canEdit={!!viewing.can_manage} onClose={() => setViewing(null)} />}

      {accessing && (
        <ContextAccessModal
          baseUrl={baseUrl}
          item={accessing}
          kindLabel="Skill"
          onClose={() => setAccessing(null)}
          onSaved={() => { setAccessing(null); refresh() }}
        />
      )}

      {moving && (
        <MoveScopeModal
          title={`复制 Skill: ${moving.name}`}
          currentScopeLabel={scope === 'user' ? '我的 (用户级)' : '项目级'}
          lockToProject={scope === 'user'}
          operationLabel="复制"
          onClose={() => setMoving(null)}
          onMove={async (target) => {
            const body: any = { scope: target.scope }
            if (target.scope === 'project') body.project_id = target.projectId
            await api(`${baseUrl}/${moving.id}/move`, { method: 'POST', body: JSON.stringify(body) })
            setMoving(null); refresh()
          }}
        />
      )}

      {copyOpen && (
        <CopyFromCatalogModal
          kind="skill"
          catalogUrl="/api/skills/catalog"
          copyUrl={`${baseUrl}/copy`}
          targetLabel={title}
          onClose={() => setCopyOpen(false)}
          onCopied={refresh}
        />
      )}

      {marketOpen && (
        <Suspense fallback={null}>
          <SkillMarketModal onClose={() => { setMarketOpen(false); refresh() }} />
        </Suspense>
      )}

      {publishingSkill && (
        <Suspense fallback={null}>
          <SkillPublishDialog skill={publishingSkill} onClose={() => setPublishingSkill(null)} onPublished={refresh} />
        </Suspense>
      )}

      {suiteDeleteSkill && (
        <SkillSuiteDeleteDialog
          skill={suiteDeleteSkill}
          suites={suitesOfSkill(suiteDeleteSkill)}
          busy={suiteDeleteBusy}
          error={suiteDeleteError}
          onDeleteOnly={() => deleteSkillOnly(suiteDeleteSkill)}
          onUninstallSuite={uninstallSuiteFromSkill}
          onClose={() => { if (!suiteDeleteBusy) setSuiteDeleteSkill(null) }}
        />
      )}
    </div>
  )
}

// 单条 skill 详情查看 / 编辑 (带 body)
function SkillBodyViewer({ baseUrl, skillId, title, onClose, canEdit }: { baseUrl: string; skillId: string; title: string; onClose: () => void; canEdit?: boolean }) {
  const [body, setBody] = useState('')
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveErr, setSaveErr] = useState('')
  useEffect(() => {
    api(`${baseUrl}/${skillId}`)
      .then((d: any) => { setBody(d?.body || ''); setLoading(false) })
      .catch(e => { setErr(e?.message || '加载失败'); setLoading(false) })
  }, [baseUrl, skillId])

  const startEdit = () => { setDraft(body); setSaveErr(''); setEditing(true) }
  const cancelEdit = () => { setEditing(false); setSaveErr('') }
  const saveEdit = async () => {
    setSaving(true); setSaveErr('')
    try {
      const d: any = await api(`${baseUrl}/${skillId}/body`, { method: 'PATCH', body: JSON.stringify({ body: draft }) })
      setBody(d?.body ?? draft)
      setEditing(false)
    } catch (e: any) {
      setSaveErr(e?.message || '保存失败')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="mobius-sheet-overlay easy-modal-overlay-in fixed inset-0 z-[60] flex items-center justify-center p-4">
      <button type="button" className="absolute inset-0 bg-black/60 backdrop-blur-sm" aria-label="关闭 SKILL.md" onClick={() => closeMobileSheet(onClose)} />
      <div className="mobius-sheet-panel easy-modal-panel-in relative flex max-h-[min(760px,calc(100vh-32px))] w-[min(760px,calc(100vw-32px))] flex-col overflow-hidden rounded-2xl shadow-2xl"
        onClick={e => e.stopPropagation()}
        style={{ background: 'var(--modal-bg)', border: '1px solid var(--border-color)' }}>
        <div className="flex items-center justify-between px-5 py-3 border-b" style={{ borderColor: 'var(--border-color)' }}>
          <span className="text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>{title} · SKILL.md</span>
          <div className="flex items-center gap-2">
            {canEdit && !editing && !loading && !err && (
              <button onClick={startEdit}
                className="h-7 px-3 text-[length:var(--fs-sm)] rounded border transition-colors hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-primary)', borderColor: 'var(--input-border)' }}>
                编辑
              </button>
            )}
            <button onClick={() => closeMobileSheet(onClose)} className="p-1 rounded hover:bg-[var(--bg-hover)] transition-colors" style={{ color: 'var(--text-muted)' }}>
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
            </button>
          </div>
        </div>
        <div className="flex-1 overflow-auto p-5">
          {loading ? <div className="text-[length:var(--fs-md)]" style={{ color: 'var(--text-muted)' }}>加载中...</div>
            : err ? <div className="text-[length:var(--fs-md)] text-red-400">{err}</div>
            : editing ? (
              <>
                <textarea autoFocus value={draft} onChange={e => { setDraft(e.target.value); setSaveErr('') }} disabled={saving}
                  rows={22}
                  className="w-full px-3 py-2 rounded-xl border text-[length:var(--fs-md)] leading-relaxed font-mono focus:outline-none focus:border-blue-500/30 resize-y"
                  style={{ background: 'var(--input-bg)', borderColor: 'var(--input-border)', color: 'var(--text-primary)' }} />
                {saveErr && <div className="text-[length:var(--fs-sm)] text-red-400 mt-2 whitespace-pre-wrap break-all">{saveErr}</div>}
                <div className="flex gap-2 mt-3">
                  <button onClick={saveEdit} disabled={saving}
                    className="h-7 px-3 text-[length:var(--fs-sm)] rounded btn-primary transition-colors disabled:opacity-40">
                    {saving ? '保存中...' : '保存'}
                  </button>
                  <button onClick={cancelEdit} disabled={saving}
                    className="h-7 px-3 text-[length:var(--fs-sm)] rounded border disabled:opacity-40"
                    style={{ color: 'var(--text-muted)', borderColor: 'var(--input-border)' }}>取消</button>
                </div>
              </>
            )
            : <pre className="text-[length:var(--fs-md)] leading-relaxed whitespace-pre-wrap font-mono p-4 rounded-xl border"
                style={{ background: 'var(--input-bg)', borderColor: 'var(--input-border)', color: 'var(--text-primary)' }}>{body}</pre>}
        </div>
      </div>
    </div>
  )
}

// 套件成员删除确认: 明确区分「仅删这一个」与「卸载整个套件」.
export function SkillSuiteDeleteDialog({
  skill,
  suites,
  busy,
  error,
  onDeleteOnly,
  onUninstallSuite,
  onClose,
}: {
  skill: any
  suites: any[]
  busy: boolean
  error: string
  onDeleteOnly: () => void
  onUninstallSuite: (suite: any) => void
  onClose: () => void
}) {
  const close = () => { if (!busy) closeMobileSheet(onClose) }
  return createPortal(
    <div className="mobius-sheet-overlay easy-modal-overlay-in fixed inset-0 z-[120] flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="删除套件技能" data-testid="skill-suite-delete-dialog">
      <button type="button" className="absolute inset-0 bg-black/60 backdrop-blur-sm" aria-label="关闭删除技能弹窗" onClick={close} />
      <div className="mobius-sheet-panel easy-modal-panel-in relative flex max-h-[min(680px,calc(100vh-32px))] w-[min(540px,calc(100vw-32px))] flex-col overflow-hidden rounded-2xl shadow-2xl" style={{ background: 'var(--modal-bg)', border: '1px solid var(--border-color)' }}>
        <header className="flex items-start justify-between gap-3 border-b px-5 py-3" style={{ borderColor: 'var(--border-color)' }}>
          <div className="min-w-0">
            <h3 className="flex items-center gap-1.5 text-[length:var(--fs-xl)] font-semibold" style={{ color: 'var(--text-primary)' }}>
              <Trash2 className="h-4 w-4 text-red-400" /> 删除技能
            </h3>
            <p className="mt-0.5 truncate text-[length:var(--fs-sm)]" style={{ color: 'var(--text-muted)' }}>{skill.name}</p>
          </div>
          <button type="button" onClick={close} disabled={busy} className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg border transition-colors hover:bg-[var(--bg-card-hover)] disabled:opacity-50" style={{ borderColor: 'var(--border-color)', color: 'var(--text-muted)' }} aria-label="关闭">
            <X className="h-4 w-4" />
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <p className="text-[length:var(--fs-sm)]" style={{ color: 'var(--text-secondary)' }}>
            这个技能属于以下套件：
          </p>
          <div className="mt-2 space-y-1 rounded-lg border p-2" style={{ borderColor: 'var(--border-color)' }}>
            {suites.map(suite => (
              <div key={suite.slug} className="flex items-center justify-between gap-2 text-[length:var(--fs-xs)]">
                <span className="truncate" style={{ color: 'var(--text-primary)' }}>{suite.name || suite.slug}</span>
                <span className="flex-shrink-0" style={{ color: 'var(--text-muted)' }}>v{suite.version}{suite.path ? ` · ${suite.path}` : ''}</span>
              </div>
            ))}
          </div>
          <p className="mt-3 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-secondary)' }}>
            <strong style={{ color: 'var(--text-primary)' }}>仅删除这个技能</strong>：套件中的其他技能保留，并从套件成员中移除它。
          </p>
          <p className="mt-1 text-[length:var(--fs-sm)]" style={{ color: 'var(--text-secondary)' }}>
            <strong style={{ color: 'var(--text-primary)' }}>卸载整个套件</strong>：删除该套件安装的全部技能，不能恢复。
          </p>
          {error && (
            <div className="mt-3 flex items-start gap-1.5 rounded-lg border px-3 py-2 text-[length:var(--fs-sm)]" style={{ borderColor: 'rgba(239,68,68,.3)', background: 'rgba(239,68,68,.08)', color: '#ef4444' }}>
              <AlertCircle className="mt-0.5 h-4 w-4 flex-shrink-0" /> {error}
            </div>
          )}
        </div>

        <footer className="flex flex-wrap items-center justify-end gap-2 border-t px-5 py-3" style={{ borderColor: 'var(--border-color)' }}>
          <button type="button" onClick={close} disabled={busy} className="h-8 rounded-lg border px-3 text-[length:var(--fs-sm)] disabled:opacity-50" style={{ borderColor: 'var(--input-border)', color: 'var(--text-muted)' }}>取消</button>
          <button
            type="button"
            onClick={onDeleteOnly}
            disabled={busy}
            data-testid="delete-suite-skill-only"
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[length:var(--fs-sm)] font-medium transition-colors hover:bg-red-500/10 disabled:opacity-50"
            style={{ borderColor: 'rgba(239,68,68,.35)', color: '#ef4444' }}
          >
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
            仅删除这个技能
          </button>
          {suites.map(suite => (
            <button
              key={suite.slug}
              type="button"
              onClick={() => onUninstallSuite(suite)}
              disabled={busy}
              data-testid={`uninstall-suite-from-skill-${suite.slug}`}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-[length:var(--fs-sm)] font-medium text-white transition-colors disabled:opacity-50"
              style={{ background: '#dc2626' }}
            >
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
              卸载套件「{suite.name || suite.slug}」
            </button>
          ))}
        </footer>
      </div>
    </div>,
    document.body,
  )
}

// =====================================================================
// IssueSkillSelector — Issue 视角的 skill 启用 / 排除
// 三种状态: 默认 (跟随用户/项目级配置) / 仅启用 (selected) / 排除 (excluded)
// 通过 PATCH /api/issues/:id 持久化
// =====================================================================
export function IssueSkillSelector({ issueId, onChange }: { issueId: string; onChange?: () => void }) {
  const [data, setData] = useState<{ available: any[]; selected: string[]; excluded: string[]; effective: any[] } | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)

  const refresh = useCallback(() => {
    setLoading(true)
    api(`/api/issues/${issueId}/skills`).then((d: any) => { setData(d); setLoading(false) })
      .catch(() => { setData(null); setLoading(false) })
  }, [issueId])

  useEffect(() => { refresh() }, [refresh])

  const persist = async (selected: string[], excluded: string[]) => {
    setSaving(true)
    try {
      await api(`/api/issues/${issueId}`, {
        method: 'PATCH',
        body: JSON.stringify({ selected_skills: selected, excluded_skills: excluded }),
      })
      onChange?.()
      refresh()
    } finally { setSaving(false) }
  }

  if (loading || !data) {
    return <div className="text-[length:var(--fs-sm)] py-2" style={{ color: 'var(--text-muted)' }}>加载 skill...</div>
  }
  if (data.available.length === 0) {
    return (
      <div className="text-[length:var(--fs-sm)] py-2" style={{ color: 'var(--text-muted)' }}>
        暂无可用 skill. 在「用户中心」或项目设置中添加.
      </div>
    )
  }

  const selectedSet = new Set(data.selected)
  const excludedSet = new Set(data.excluded)
  const usingWhitelist = data.selected.length > 0

  type State = 'default' | 'selected' | 'excluded'
  const stateOf = (id: string): State => {
    if (excludedSet.has(id)) return 'excluded'
    if (selectedSet.has(id)) return 'selected'
    return 'default'
  }
  const cycle = (id: string) => {
    let nextSel = data.selected.slice()
    let nextExc = data.excluded.slice()
    const cur = stateOf(id)
    nextSel = nextSel.filter(x => x !== id)
    nextExc = nextExc.filter(x => x !== id)
    if (cur === 'default') nextSel.push(id)
    else if (cur === 'selected') nextExc.push(id)
    persist(nextSel, nextExc)
  }
  const clearAll = () => persist([], [])

  return (
    <div>
      <div className="flex items-center justify-between mb-2">
        <span className="text-[length:var(--fs-lg)] font-semibold" style={{ color: 'var(--text-muted)' }}>
          Skill ({data.effective.length}/{data.available.length} 启用)
        </span>
        {(data.selected.length > 0 || data.excluded.length > 0) && (
          <button onClick={clearAll} disabled={saving}
            className="text-[length:var(--fs-xs)] px-1.5 py-0.5 rounded border hover:bg-[var(--bg-hover)] transition-colors"
            style={{ color: 'var(--text-muted)', borderColor: 'var(--input-border)' }}>
            重置
          </button>
        )}
      </div>
      <p className="text-[length:var(--fs-xs)] mb-2" style={{ color: 'var(--text-muted)' }}>
        {usingWhitelist ? '白名单模式: 只有勾选的 skill 会注入' : '默认模式: 全部启用, 标记为排除的不注入'}
      </p>
      <div className="space-y-1">
        {data.available.map((sk: any) => {
          const st = stateOf(sk.id)
          const colors = st === 'selected'
            ? { bg: 'rgba(34,197,94,0.10)', border: 'rgba(34,197,94,0.4)', text: '#22c55e', label: '✓ 启用' }
            : st === 'excluded'
            ? { bg: 'rgba(239,68,68,0.10)', border: 'rgba(239,68,68,0.4)', text: '#ef4444', label: '✕ 排除' }
            : { bg: 'transparent', border: 'var(--input-border)', text: 'var(--text-muted)', label: '默认' }
          return (
            <button key={sk.id} onClick={() => cycle(sk.id)} disabled={saving}
              className="w-full text-left p-2 rounded-md border transition-colors hover:bg-[var(--bg-card-hover)]"
              style={{ background: colors.bg, borderColor: colors.border }}>
              <div className="flex items-center justify-between gap-2">
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="text-[length:var(--fs-lg)] font-medium truncate" style={{ color: 'var(--text-primary)' }}>{sk.name}</span>
                    <span className="text-[length:var(--fs-2xs)] px-1 py-0.5 rounded flex-shrink-0" style={{ color: 'var(--text-muted)', background: 'rgba(255,255,255,0.05)' }}>
                      {sk.scope === 'project' ? '项目' : '用户'}
                    </span>
                  </div>
                  {sk.description && (
                    <p className="text-[length:var(--fs-xs)] line-clamp-1 mt-0.5" style={{ color: 'var(--text-muted)' }}>{sk.description}</p>
                  )}
                </div>
                <span className="text-[length:var(--fs-xs)] flex-shrink-0" style={{ color: colors.text }}>{colors.label}</span>
              </div>
            </button>
          )
        })}
      </div>
    </div>
  )
}
