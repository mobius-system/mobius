import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const readComponent = name => readFileSync(new URL(`../src/components/${name}.tsx`, import.meta.url), 'utf8')
const chat = readComponent('chat')
const graphOpen = chat.indexOf('const openSkillGraph = useCallback')
const graphEnd = chat.indexOf('const renderAdvancedSessionActions', graphOpen)
const requests = [...chat.matchAll(/api\(`\/api\/sessions\/[^`]+\/selection-snapshot`\)/g)]
assert.equal(requests.length, 1, 'The chat must not load the full catalog for button counts')
assert.ok(requests[0].index > graphOpen && requests[0].index < graphEnd, 'The graph loads its snapshot on demand')

const editor = readComponent('session-welcome')
assert.match(editor, /if \(!resourcesActive\) return[^]*?api\(`\/api\/sessions\/\$\{sessionId\}\/selection-snapshot`\)/)
assert.doesNotMatch(readComponent('easy-session-chat-input'), /skillMemoryCounts/)
