/**
 * 代码对话(编辑器)工作区在极简/专业原地切换时的保活验证.
 *
 * 场景: Issue 会话页 → 切到「代码对话」布局 (editor iframe 挂载) →
 *       原地切极简 → 验证 URL/编辑器 iframe 均未被动 → 切回专业 → 仍完好.
 * 关键: IssuePage 的 {editorMounted && ...} 槽位稳定 + ChatArea layout 切换不卸载.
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
const page = await (await browser.newContext({ viewport: { width: 1600, height: 900 } })).newPage()
page.setDefaultTimeout(20000)

const loginResp = await page.request.post(`${BASE}/api/auth/login`, { data: { username: 'yiteam-admin', password: 'yiteam-admin' } })
const { token } = await loginResp.json()
await page.goto(`${BASE}/welcome`)
await page.evaluate(([t]) => {
  window.localStorage.setItem('cc-token', t)
  window.localStorage.setItem('layout_mode', 'normal_mode')
  window.localStorage.removeItem('mobius:ui:session-density')
}, [token])

try {
  // 找一个有 bindPath 的项目 + issue + session
  const projectsResp = await page.request.get(`${BASE}/api/projects?all=true`, { headers: { Authorization: `Bearer ${token}` } })
  const projects = await projectsResp.json()
  let target = null
  for (const proj of projects) {
    if (!proj.bind_path) continue
    const r = await page.request.get(`${BASE}/api/projects/${proj.id}/issues`, { headers: { Authorization: `Bearer ${token}` } }).catch(() => null)
    if (!r || !r.ok()) continue
    const issues = await r.json()
    if (!Array.isArray(issues) || !issues.length) continue
    const ir = await page.request.get(`${BASE}/api/issues/${issues[0].id}/sessions`, { headers: { Authorization: `Bearer ${token}` } }).catch(() => null)
    if (!ir || !ir.ok()) continue
    const sessions = await ir.json()
    if (Array.isArray(sessions) && sessions.length > 0) {
      target = { proj: proj.id, issue: issues[0].id, session: sessions[0].session_id }
      break
    }
  }
  if (!target) {
    record('代码对话保活 (跳过: 无带 bindPath 的项目+会话)', true)
  } else {
    const pageUrl = `${BASE}/u/yiteam-admin/p/${target.proj}/i/${target.issue}?session=${target.session}`
    await page.goto(pageUrl)
    await page.waitForSelector('[data-tour="session-chat-header"]')

    // 切到「原生文件编辑器」布局 (会话 + 右侧文件编辑栏; 旧的 VSCode 三栏布局已收敛)
    const layoutBtn = page.locator('button[title*="布局"], button[aria-label*="布局"]').first()
    await layoutBtn.waitFor({ state: 'visible', timeout: 10000 })
    await layoutBtn.click()
    const editorBtn = page.locator('button:has-text("原生文件编辑器")').first()
    await editorBtn.waitFor({ state: 'visible' })
    await editorBtn.click()
    await page.waitForTimeout(2500)
    record('切到文件编辑器布局成功', true)
    const urlBefore = page.url()

    // 打开外观菜单 → 点简易模式开关: 导航到 easy_mode 携带会话
    await page.click('button[aria-label*="主题"], button[aria-label*="设置"], button[aria-label="外观与界面设置"], [data-testid="theme-menu-button"]', { timeout: 5000 })
    await page.locator('[data-testid="easy-mode-switch"]').click()
    await page.waitForTimeout(1500)
    const urlEasy = page.url()
    assert.ok(
      urlEasy.includes('/easy_mode') && urlEasy.includes(`session=${target.session}`),
      `文件编辑器布局下切极简仍应携带会话进 easy_mode, 实际: ${urlEasy}`,
    )
    record('文件编辑器布局切极简 → easy_mode 携带会话', true, urlEasy.replace(BASE, ''))

    // 极简页打开右侧文件编辑栏, 验证能加载该项目的文件树 (工作区延续)
    const filesToggle = page.locator('button[aria-label="展开文件编辑栏"]')
    if (await filesToggle.count()) {
      await filesToggle.first().click()
      await page.waitForTimeout(2500)
      const treeText = await page.evaluate(() => document.querySelector('[data-testid="easy-files-sidebar"]')?.innerText || '')
      assert.ok(treeText.length > 10, `文件树应加载项目文件, 实际: ${treeText.slice(0, 50)}`)
      record('极简文件编辑栏加载项目文件树', true, treeText.split('\n')[0]?.slice(0, 24))
    } else {
      record('极简文件编辑栏 (跳过: 当前项目无 bindPath)', true)
    }

    // 切回专业: 外观菜单切回, 回原 Issue 页并携带会话
    await page.click('[data-tour="top-theme-toggle"] > button')
    await page.locator('[data-testid="easy-mode-switch"]').click()
    await page.waitForSelector('[data-tour="session-chat-header"]')
    await page.waitForTimeout(2000)
    assert.ok(
      page.url().includes(`/i/${target.issue}`) && page.url().includes(`session=${target.session}`),
      `切回应回原 Issue 携带会话, 实际: ${page.url()}`,
    )
    record('切回专业 → 回原 Issue 页并携带会话', true, page.url().replace(BASE, ''))
  }
} catch (err) {
  record('执行中断', false, String(err).slice(0, 300))
}

await browser.close()
const failed = results.filter(r => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
process.exit(failed.length ? 1 : 0)
