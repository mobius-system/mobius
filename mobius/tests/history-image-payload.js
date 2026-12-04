const assert = require('assert')
const { historyEntryImageAt, projectHistoryEntryImages } = require('../backend/services/history-image-payload')

const base64 = Buffer.from('image payload').toString('base64')
const entry = {
  type: 'user',
  uuid: 'image-entry-test',
  message: {
    content: [{
      type: 'tool_result',
      content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: base64 } }],
    }],
  },
  toolUseResult: { file: { base64 } },
}

const projected = projectHistoryEntryImages('image-session-test', entry)
const projectedSource = projected.message.content[0].content[0].source
assert.strictEqual(projectedSource.type, 'url')
assert.match(projectedSource.url, /^\/access_base64_image\?/)
assert.strictEqual(projected.toolUseResult.file.base64, '[base64 omitted]')
assert.strictEqual(JSON.stringify(projected).includes(base64), false)
assert.deepStrictEqual(historyEntryImageAt(entry, 0), { mime: 'image/png', base64 })

const envelopeEntry = {
  uuid: 'envelope-entry',
  message: { content: [{ type: 'tool_result', content: [{ type: 'text', text: JSON.stringify({ image_url: `data:image/png;base64,${base64}` }) }] }] },
}
const projectedEnvelope = projectHistoryEntryImages('image-session-test', envelopeEntry)
assert.match(projectedEnvelope.message.content[0].content[0].text, /\/access_base64_image\?/)
assert.strictEqual(projectedEnvelope.message.content[0].content[0].text.includes(base64), false)

const projectedWrappedEnvelope = projectHistoryEntryImages('image-session-test', {
  uuid: 'wrapped-envelope-entry',
  message: { content: `Image: data:image/png;base64,${base64}` },
})
assert.match(projectedWrappedEnvelope.message.content, /\/access_base64_image\?/)
assert.strictEqual(projectedWrappedEnvelope.message.content.includes(base64), false)

const unusedOnly = projectHistoryEntryImages('image-session-test', { toolUseResult: { file: { base64 } } })
assert.strictEqual(unusedOnly.toolUseResult.file.base64, '[base64 omitted]')

const truncatedEntry = {
  payload: { output: [{ type: 'input_text', text: JSON.stringify({ detail: 'high', image_url: `data:image/png;base64,${base64}…1499722 chars truncated…${base64}` }) }] },
}
const truncatedProjection = projectHistoryEntryImages('image-session-test', truncatedEntry, 'truncated')
assert.deepStrictEqual(JSON.parse(truncatedProjection.payload.output[0].text), { detail: 'high', image_url: '[base64 omitted]' })
assert.strictEqual(JSON.stringify(truncatedProjection).includes(base64), false)
assert.strictEqual(historyEntryImageAt(truncatedEntry, 0), null)
assert.strictEqual(projectHistoryEntryImages('image-session-test', truncatedProjection, 'truncated'), truncatedProjection)

const uuidFallback = projectHistoryEntryImages('image-session-test', {
  message: { content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: base64 } }] },
}, 'sha1:stored-row')
assert.match(uuidFallback.message.content[0].source.url, /entry_uuid=sha1%3Astored-row/)

// MCP ImageContent ({ type: 'image', data, mimeType }) inside stringified event_msg/item_completed
const mcpEntry = {
  uuid: 'mcp-image-entry',
  type: 'event_msg',
  payload: {
    type: 'item_completed',
    item: {
      type: 'McpToolCall',
      result: {
        content: [{
          type: 'text',
          text: JSON.stringify({
            content: [
              { type: 'image', data: base64, mimeType: 'image/png' },
              { type: 'text', text: 'film.png' },
            ],
          }),
        }],
      },
    },
  },
}
const projectedMcp = projectHistoryEntryImages('image-session-test', mcpEntry)
const parsedMcpText = JSON.parse(projectedMcp.payload.item.result.content[0].text)
assert.strictEqual(parsedMcpText.content[0].data, undefined)
assert.match(parsedMcpText.content[0].url, /^\/access_base64_image\?.*entry_uuid=mcp-image-entry.*image_index=0/)
assert.strictEqual(JSON.stringify(projectedMcp).includes(base64), false)
assert.deepStrictEqual(historyEntryImageAt(mcpEntry, 0), { mime: 'image/png', base64 })

// Multi-megabyte base64 data URL must not trigger RegExp stack overflow
const giantBase64 = Buffer.alloc(4 * 1024 * 1024, 0x41).toString('base64')
const giantEntry = {
  uuid: 'giant-image-entry',
  payload: { output: [{ type: 'input_image', image_url: `data:image/png;base64,${giantBase64}` }] },
}
const projectedGiant = projectHistoryEntryImages('image-session-test', giantEntry)
assert.match(projectedGiant.payload.output[0].image_url, /^\/access_base64_image\?.*image_index=0/)
assert.strictEqual(historyEntryImageAt(giantEntry, 0)?.base64.length, giantBase64.length)

console.log('✅ history-image-payload: all assertions passed')
