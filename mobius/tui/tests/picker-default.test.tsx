/**
 * Project / issue pickers must open with the cursor on the "skip" row.
 *
 * Both pickers place a create action first and the easy default second; before
 * this guard the cursor started on row 0, so pressing Enter created a new
 * project/task instead of using the skip option.
 *
 * Run: npm run test:picker
 */
import React from 'react'
import { render } from 'ink-testing-library'
import { SearchableSelect } from '../src/components/PrepScreen.js'

let pass = 0
let fail = 0
function ok(condition: boolean, message: string) {
  if (condition) {
    pass += 1
    console.log(`  ✓ ${message}`)
  } else {
    fail += 1
    console.error(`  ✗ ${message}`)
  }
}
const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

const easy = '🕊️ 默认项目「快捷任务」'
const items = [
  { label: easy, desc: '一键创建并进入', value: '__easy_project__' },
  { label: '', value: '__sep__', disabled: true },
  { label: '📁 已有项目', value: 'p-1' },
]

async function main() {
  console.log('[picker] default cursor')
  let picked: string | null = null
  // SearchableSelect prepends the create row; the cursor must still land on the
  // skip row, not on "create new project".
  const { lastFrame, unmount } = render(
    React.createElement(SearchableSelect, {
      title: '选择当前路径的绑定项目',
      placeholder: '输入项目名或描述',
      items,
      createItem: { label: '🚀 创建新项目', value: '__create__' },
      onSelect: (value: string) => { picked = value },
      onCreate: () => { picked = '__create__' },
    }),
  )
  await delay(30)

  const frame = strip(lastFrame() ?? '')
  ok(frame.includes(`❯ ${easy}`), 'cursor starts on the skip row')
  ok(!frame.includes('❯ 🚀 创建新项目'), 'cursor does not start on the create row')
  ok(picked === null, 'nothing is selected before pressing Enter')
  unmount()

  console.log(`\n==== PICKER RESULT: ${pass} passed, ${fail} failed ====`)
  if (fail > 0) process.exit(1)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
