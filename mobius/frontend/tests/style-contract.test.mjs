/**
 * 设计系统契约回归锁 (mobius-style skill 的一部分)。
 *
 * 锁住:
 *   1. 字体七档位与八个主题仍然存在;
 *   2. 语义色 token 在深/浅主题都存在, 且 catalog 覆盖;
 *   3. 不允许新增样式硬错误 (相对 design/style-baseline.json);
 *   4. 关键表面 (图谱/记忆弹窗/欢迎页/会话) 不得出现字面量 px 字号。
 *
 * 运行: node frontend/tests/style-contract.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '../../..')
const frontend = path.join(repoRoot, 'mobius/frontend')
const designRoot = path.join(frontend, 'design')
const skillLib = path.join(repoRoot, '.mobius/skills/mobius-style/scripts/lib')
const importLib = name => import(pathToFileURL(path.join(skillLib, name)).href)

const { loadTokens } = await importLib('css-tokens.mjs')
const { scan, fingerprint } = await importLib('scan.mjs')
const { updateTokenValue, themeSelector } = await importLib('css-edit.mjs')
const { contrastRatio } = await importLib('contrast.mjs')

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'))
const tokens = loadTokens({
  indexCss: path.join(frontend, 'src/index.css'),
  fontTiersCss: path.join(frontend, 'src/font-tiers.css'),
})
const catalog = readJson(path.join(designRoot, 'tokens.catalog.json'))
const allowlist = readJson(path.join(designRoot, 'allowlist.json'))
const baseline = readJson(path.join(designRoot, 'style-baseline.json'))

// ── 1. 字体档位 ──
assert.deepEqual(
  Object.keys(tokens.fonts).sort(),
  ['--fs-2xl', '--fs-2xs', '--fs-lg', '--fs-md', '--fs-sm', '--fs-xl', '--fs-xs'].sort(),
  '字体七档位缺失/改名',
)
for (const token of Object.keys(catalog.fonts)) {
  assert.ok(tokens.fonts[token], `catalog 字体 token ${token} 在 font-tiers.css 不存在`)
}

// ── 2. 主题与语义色 ──
const requiredThemes = ['default', 'purple', 'ocean', 'forest', 'sunset', 'mono', 'autumn', 'light']
for (const theme of requiredThemes) assert.ok(tokens.themes[theme], `主题 ${theme} 缺失`)
const semantic = ['--text-success', '--text-danger', '--text-warning', '--accent-suite', '--accent-market', '--text-on-accent']
for (const token of semantic) {
  for (const theme of ['default', 'light']) {
    assert.ok(tokens.themes[theme]?.[token], `${theme} 主题缺少语义色 ${token}`)
    assert.ok(catalog.colors[token], `catalog 未登记语义色 ${token}`)
  }
}
for (const token of Object.keys(catalog.colors)) {
  assert.ok(tokens.themes.default[token], `catalog 颜色 token ${token} 不在 default 主题`)
}

// ── 3. 不允许新增硬错误 ──
const result = scan({ repoRoot, allowlist })
const currentErrors = new Map()
for (const finding of result.findings) {
  if (finding.severity !== 'error') continue
  const key = fingerprint(finding.rule, finding.file, finding.match)
  currentErrors.set(key, (currentErrors.get(key) || 0) + 1)
}
const newErrors = []
for (const [key, count] of currentErrors) {
  const allowedCount = baseline.errors?.[key] || 0
  if (count > allowedCount) newErrors.push(`${key} (+${count - allowedCount})`)
}
assert.deepEqual(newErrors, [], `出现新的样式错误 (请修复或加入 allowlist/baseline):\n${newErrors.join('\n')}`)

// ── 4. 关键表面不得有字面量 px 字号 ──
const keySurfaces = new Set([
  'components/skill-graph-panel.tsx',
  'components/session-welcome.tsx',
  'components/global-create.tsx',
  'components/chat.tsx',
])
const keyLiteral = result.findings.filter(f => f.rule === 'literal-font-size' && keySurfaces.has(f.file))
assert.equal(keyLiteral.length, 0, `关键表面出现字面量 px 字号: ${keyLiteral.map(f => `${f.file}:${f.line} ${f.match}`).join(', ')}`)

// ── 5. token 编辑器与对比度工具 ──
const sampleCss = ':root {\n  --text-primary: #fff;\n}\n.light {\n  --text-primary: #000;\n}'
const edited = updateTokenValue(sampleCss, ':root', '--text-primary', '#123456')
assert.equal(edited.changed, true, 'token 应被修改')
assert.match(edited.css, /--text-primary: #123456;/, 'default 主题应写入新值')
assert.match(edited.css, /\.light \{\n  --text-primary: #000;/, 'light 主题不应被误改')
assert.equal(themeSelector('dark'), ':root')
assert.equal(themeSelector('light'), '.light')
assert.ok(contrastRatio('#000000', '#ffffff') > 20, '黑/白对比度计算异常')
assert.ok(contrastRatio(tokens.themes.default['--text-muted'], tokens.themes.default['--modal-bg']) >= 4.5,
  'default 主题 --text-muted 对比度应 ≥4.5')

// ── 6. mobius-style 必须独立可用 (不依赖其他设计 Skill) ──
const skillDir = path.join(repoRoot, '.mobius/skills/mobius-style')
if (fs.existsSync(skillDir)) {
  const skillMd = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')
  assert.doesNotMatch(skillMd, /impeccable/i, 'mobius-style 不应把其他设计 Skill 写成前置依赖')
  assert.ok(fs.existsSync(path.join(skillDir, 'reference/design-review.md')), '应自带独立设计审查清单')
  assert.ok(fs.existsSync(path.join(skillDir, 'reference/typography.md')), '应自带有场景的字号指南')
  const typography = fs.readFileSync(path.join(skillDir, 'reference/typography.md'), 'utf8')
  for (const section of ['一页决策卡', '欢迎页', '会话 / 聊天', '弹窗 / 面板', '技能图谱', '表单 / 设置', '红线']) {
    assert.match(typography, new RegExp(section), `字号指南缺少场景: ${section}`)
  }
  assert.match(skillMd, /reference\/typography\.md/, 'SKILL.md 应链到字号场景指南')
  const styleCli = fs.readFileSync(path.join(skillDir, 'scripts/style.mjs'), 'utf8')
  assert.match(styleCli, /command === 'review'/, 'style CLI 应有独立 review 命令')
}

console.log(`style-contract: ok (baseline ${Object.values(baseline.errors || {}).reduce((a, b) => a + b, 0)} errors, current ${result.summary.counts.error})`)
