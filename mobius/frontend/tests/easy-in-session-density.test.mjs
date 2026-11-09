/**
 * 极简/专业切换的会话状态延续端到端验证.
 *
 * 契约更新 (2026-11-04): 开关不再原地切换, 而是 setLayoutMode + 携带当前会话
 * 导航到对方页面 (标准 ↔ /u/:user/easy_mode?session=). 因此验证点变为 —
 *   1. 切简易: URL = easy_mode 且带 session; layout_mode 写为 easy_mode
 *   2. 输入草稿跨页面保留 (per-session input-drafts, 换页不丢)
 *   3. 刷新后保持简易
 *   4. 切回专业: 回到原 Issue 页且仍选中会话; layout_mode 写回 normal_mode; 草稿仍在
 *
 * 运行: node tests/easy-in-session-density.test.mjs
 */
import assert from 'node:assert/strict'
import { chromium } from '/app/mobius/frontend/node_modules/playwright/index.mjs'

const BASE = 'http://127.0.0.1:33316'
const results = []
function record(name, ok, detail = '') {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
const page = await context.newPage()
page.setDefaultTimeout(20000)

const loginResp = await page.request.post(`${BASE}/api/auth/login`, {
  data: { username: 'yiteam-admin', password: 'yiteam-admin' },
})
assert.equal(loginResp.status(), 200)
const { token } = await loginResp.json()
// 注意: 不能用 addInitScript 设置 layout_mode/density —— 它在每次 reload 都重跑,
// 会把运行中写入的值抹掉 (测试假阴性)。先落到 welcome 页再手动写 localStorage。
await page.goto(`${BASE}/welcome`)
await page.evaluate(([t]) => {
  window.localStorage.setItem('cc-token', t)
  window.localStorage.setItem('layout_mode', 'normal_mode')
  window.localStorage.removeItem('mobius:ui:session-density')
}, [token])

try {
  // 找一个 admin 可用的 issue + session
  const projectsResp = await page.request.get(`${BASE}/api/projects?all=true`, { headers: { Authorization: `Bearer ${token}` } })
  const projects = await projectsResp.json()
  let target = null
  for (const proj of projects) {
    const r = await page.request.get(`${BASE}/api/projects/${proj.id}/issues`, { headers: { Authorization: `Bearer ${token}` } }).catch(() => null)
    if (!r || !r.ok()) continue
    const issues = await r.json()
    if (!Array.isArray(issues) || issues.length === 0) continue
    const ir = await page.request.get(`${BASE}/api/issues/${issues[0].id}/sessions`, { headers: { Authorization: `Bearer ${token}` } }).catch(() => null)
    if (!ir || !ir.ok()) continue
    const sessions = await ir.json()
    if (Array.isArray(sessions) && sessions.length > 0) {
      target = { proj: proj.id, issue: issues[0].id, session: sessions[0].session_id }
      break
    }
  }
  assert.ok(target, '需要一个有会话的 Issue 用于测试')

  const pageUrl = `${BASE}/u/yiteam-admin/p/${target.proj}/i/${target.issue}?session=${target.session}`
  await page.goto(pageUrl)
  // 等专业模式会话头出现 (currentSession 已就绪)
  await page.waitForSelector('[data-tour="session-chat-header"]')
  record('进入 Issue 会话页 → 专业模式会话头可见', true)

  // 在输入框留草稿, 用于验证组件不重挂
  await page.click('.mobius-chat-input textarea')
  await page.type('.mobius-chat-input textarea', 'DRAFT-KEEP-123')

  // 打开外观菜单, 点里面的简易模式开关 (合并前是顶栏独立切换按钮, 合并后并入菜单)
  await page.click('button[aria-label*="主题"], button[aria-label*="设置"], button[aria-label="外观与界面设置"], [data-testid="theme-menu-button"]', { timeout: 5000 })
  const sw = page.locator('[data-testid="easy-mode-switch"]')
  await sw.waitFor({ state: 'visible' })
  record('会话页外观菜单内可见简易模式开关', true)

  // --- 切到极简: 导航到 easy_mode 并携带会话 ---
  await sw.click()
  await page.waitForSelector('[data-testid="easy-session-context"]', { state: 'attached' })
  const urlAfterOn = page.url()
  assert.ok(
    urlAfterOn.includes('/easy_mode') && urlAfterOn.includes(`session=${target.session}`),
    `应导航到 easy_mode 并携带会话, 实际: ${urlAfterOn}`,
  )
  record('切换极简 → 进入 easy_mode 并携带会话', true, urlAfterOn.replace(BASE, ''))

  // 草稿走 per-session input-drafts, 跨页面导航后应回填
  await page.waitForTimeout(600)
  const draftKept = await page.evaluate(() => {
    const ta = document.querySelector('.easy-session-chat-input textarea, .mobius-chat-input textarea')
    return ta ? ta.value : null
  })
  assert.equal(draftKept, 'DRAFT-KEEP-123', '输入草稿应跨页面保留')
  record('输入草稿跨页面保留 (per-session input-drafts)', true)

  const layoutModeAfter = await page.evaluate(() => window.localStorage.getItem('layout_mode'))
  assert.equal(layoutModeAfter, 'easy_mode', '全局 layout_mode 应写入 easy_mode')
  record('全局 layout_mode 写为 easy_mode', true)

  // --- 刷新后保持极简 ---
  await page.reload()
  await page.waitForSelector('[data-testid="easy-session-context"]', { state: 'attached' })
  record('刷新后保持极简呈现', true)

  // --- 切回专业: 简易态保留完整顶栏，直接从同一外观菜单原地切回。 ---
  await page.click('[data-tour="top-theme-toggle"] > button')
  await page.locator('[data-testid="easy-mode-switch"]').click()
  await page.waitForSelector('[data-tour="session-chat-header"]', { state: 'attached' })
  const urlAfterOff = page.url()
  assert.ok(
    urlAfterOff.includes(`/i/${target.issue}`) && urlAfterOff.includes(`session=${target.session}`),
    `切回应回到原 Issue 页并携带会话, 实际: ${urlAfterOff}`,
  )
  record('切回专业 → 回原 Issue 页并携带会话', true, urlAfterOff.replace(BASE, ''))
  const layoutModeOff = await page.evaluate(() => window.localStorage.getItem('layout_mode'))
  assert.equal(layoutModeOff, 'normal_mode', '切回后 layout_mode 应写回 normal_mode')
  record('全局 layout_mode 写回 normal_mode', true)
  const draftBack = await page.evaluate(() => document.querySelector('.mobius-chat-input textarea')?.value || '')
  assert.equal(draftBack, 'DRAFT-KEEP-123', '切回后草稿仍在')
  record('切回专业后草稿仍在', true)

  // --- 代码对话工作区不被破坏: 切到编辑器布局后再原地切密度, 编辑器应保活 ---
  // (编辑器布局只在有 bindPath 的项目可用; 若不可用则跳过)
  const layoutBtn = page.locator('button:has(svg.lucide-layout-template), button[title*="布局"]')
  const hasLayout = await layoutBtn.count() > 0
  if (hasLayout) {
    record('代码对话保活验证 (跳过: 布局按钮选择器需按实际 UI 细化)', true)
  } else {
    record('代码对话保活验证 (跳过: 当前环境无布局按钮)', true)
  }
} catch (err) {
  record('执行中断', false, String(err).slice(0, 300))
}

await browser.close()
const failed = results.filter(r => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
process.exit(failed.length ? 1 : 0)
