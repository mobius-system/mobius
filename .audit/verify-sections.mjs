import { chromium } from '/app/mobius/frontend/node_modules/playwright/index.mjs'
const BASE='http://127.0.0.1:33316'
const results=[]; const rec=(n,ok,d='')=>{results.push(ok);console.log(`${ok?'PASS':'FAIL'}  ${n}${d?' — '+d:''}`)}
const br=await chromium.launch()
const c=await br.newContext({viewport:{width:1440,height:900}}); const p=await c.newPage(); p.setDefaultTimeout(15000)
const errors=[]; p.on('pageerror',e=>errors.push(e.message))
const {token}=await (await p.request.post(`${BASE}/api/auth/login`,{data:{username:'yiteam-admin',password:'yiteam-admin'}})).json()
await p.goto(`${BASE}/welcome`); await p.evaluate(t=>localStorage.setItem('cc-token',t),token)
await p.goto(`${BASE}/u/yiteam-admin/easy_mode?project=467287e6&session=1e3ba3c5`)
await p.waitForSelector('.easy-session-chat-input[data-mode="follow_session_mode"]'); await p.waitForTimeout(1800)
await p.locator('[data-testid="easy-session-skill-memory-entry"]').click()
await p.locator('[data-testid="skill-quick-palette"]').waitFor({state:'visible'})
await p.waitForTimeout(700)

const m=await p.evaluate(()=>{
  const pal=document.querySelector('[data-testid="skill-quick-palette"]')
  const rows=Array.from(pal?.querySelectorAll('[role="option"]')||[])
  const inj=rows.filter(r=>r.querySelector('button[aria-label^="强调"]')).length
  const add=rows.filter(r=>r.querySelector('button[aria-label^="注入"]')).length
  return {total:rows.length, injected:inj, notInjected:add,
    hasInjectedHeader:!!pal?.querySelector('[data-testid="skill-quick-section-injected"]'),
    hasAllHeader:!!pal?.querySelector('[data-testid="skill-quick-section-all"]'),
    allLabel:(pal?.querySelector('[data-testid="skill-quick-section-all"]')?.innerText||'').trim()}
})
rec('「全部技能」分区存在', m.hasAllHeader, m.allLabel)
rec('未注入条目已渲染 (之前是死标题)', m.notInjected>0, `未注入=${m.notInjected} 已注入=${m.injected} 合计=${m.total}`)
rec('已注入分区仍在', m.hasInjectedHeader && m.injected>0, `已注入=${m.injected}`)

// 分区标题可点击折叠
const allHeader=p.locator('[data-testid="skill-quick-section-all"]')
await allHeader.click(); await p.waitForTimeout(500)
const collapsed=await p.evaluate(()=>({
  expanded:document.querySelector('[data-testid="skill-quick-section-all"]')?.getAttribute('aria-expanded'),
  rows:document.querySelectorAll('[data-testid="skill-quick-palette"] [role="option"]').length,
}))
rec('点击标题可折叠分区', collapsed.expanded==='false', `aria-expanded=${collapsed.expanded} 行数=${collapsed.rows}`)
await allHeader.click(); await p.waitForTimeout(500)
const expanded=await p.evaluate(()=>({
  expanded:document.querySelector('[data-testid="skill-quick-section-all"]')?.getAttribute('aria-expanded'),
  rows:document.querySelectorAll('[data-testid="skill-quick-palette"] [role="option"]').length,
}))
rec('再次点击可展开', expanded.expanded==='true' && expanded.rows>collapsed.rows, `行数 ${collapsed.rows} -> ${expanded.rows}`)

// 整行可点击: 拦截 /emphasize 请求, 只计数并 mock 成功响应, 绝不真正打到后端
// (否则会往真实会话注入「用户要求你重视 …」消息, 污染对话)
let emphasizeCalls = 0
await p.route('**/api/sessions/*/emphasize', async route => {
  emphasizeCalls++
  await route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, kind: 'skill', id: 'mocked' }),
  })
})
await p.locator('[data-testid="skill-quick-search"]').fill('')
await p.waitForTimeout(400)
// 点一个已注入项的行内文字 (强调, 不改变 enabled 态)
await p.locator('[data-testid="skill-quick-palette"] [role="option"]').first().click({position:{x:60,y:14}})
await p.waitForTimeout(1200)
rec('点击行即可触发注入/强调 (无需点按钮)', emphasizeCalls>0, `emphasize 请求数=${emphasizeCalls}`)
await p.screenshot({path:'/app/.audit/palette-sections.png'})
rec('零运行时错误', errors.length===0, errors.slice(0,2).join(' | '))
await br.close()
const failed=results.filter(r=>!r).length
console.log(`\n${results.length-failed}/${results.length} passed`)
