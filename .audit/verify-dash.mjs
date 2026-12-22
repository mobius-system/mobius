import { chromium } from '/app/mobius/frontend/node_modules/playwright/index.mjs'
const BASE='http://127.0.0.1:33316'
const results=[]; const rec=(n,ok,d='')=>{results.push(ok);console.log(`${ok?'PASS':'FAIL'}  ${n}${d?' — '+d:''}`)}
const br=await chromium.launch(); const c=await br.newContext({viewport:{width:1440,height:900}}); const p=await c.newPage(); p.setDefaultTimeout(15000)
const {token}=await (await p.request.post(`${BASE}/api/auth/login`,{data:{username:'yiteam-admin',password:'yiteam-admin'}})).json()
await p.goto(`${BASE}/welcome`); await p.evaluate(t=>localStorage.setItem('cc-token',t),token)
await p.goto(`${BASE}/u/yiteam-admin/easy_mode?project=467287e6&session=1e3ba3c5`)
await p.waitForSelector('.easy-session-chat-input[data-mode="follow_session_mode"]'); await p.waitForTimeout(1800)
await p.locator('[data-testid="easy-session-tool-trigger"]').first().click(); await p.waitForTimeout(350)
await p.locator('[data-testid="easy-session-tool-menu"]').getByText('技能图谱',{exact:true}).first().click()
await p.locator('[role="dialog"][aria-label="技能图谱"]').waitFor({state:'visible'}); await p.waitForTimeout(1200)
// 来源模式: 应有 member(虚线) / origin(点线) 两种线型
const btn=p.getByRole('button',{name:'来源',exact:true}).last(); await btn.click(); await p.waitForTimeout(900)
const m=await p.evaluate(()=>{
  const paths=Array.from(document.querySelectorAll('.react-flow__edge-path'))
  const dash=paths.map(x=>getComputedStyle(x).strokeDasharray)
  return {total:paths.length, solid:dash.filter(d=>!d||d==='none').length, dashed:dash.filter(d=>d&&d!=='none').length,
    legend:(document.querySelector('[data-testid="skill-graph-legend"]')?.innerText||'').replace(/\s+/g,' ')}
})
rec('来源模式有线型区分', m.dashed>0, `总边=${m.total} 实线=${m.solid} 有线型=${m.dashed}`)
rec('图例说明关系线型', m.legend.includes('目录归属')&&m.legend.includes('套件成员')&&m.legend.includes('市场来源'), m.legend.slice(0,140))
await p.screenshot({path:'/app/.audit/graph-legend.png'})
await br.close()
const failed=results.filter(r=>!r).length
console.log(`\n${results.length-failed}/${results.length} passed`)
