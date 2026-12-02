const fs = require('fs')
const path = require('path')

const { deprecatedMobiusJsonlPathOf: mobiusJsonlPathOf } = require('./mobius-agent-history-deprecated') // [deprecated-compat] 旧双轨字节统计
const { agentJsonlPathOf } = require('./agent-jsonl-path')

let _historyStoreModule = null
function historyStore() {
  if (!_historyStoreModule) _historyStoreModule = require('./mobius-agent-history')
  return _historyStoreModule
}

const TIME_CONSUME_WATERFALL_VERSION = 7
const MIN_STEP_MS = 1000
const JOB_DONE_KEYWORD = 'declare_job_done'
const STREAM_CHUNK_BYTES = 256 * 1024
const LARGE_RAW_LINE_THRESHOLD = 64 * 1024

function timeConsumeWaterfallCachePathOf(jsonlPath) {
  if (!jsonlPath || typeof jsonlPath !== 'string') return null
  return jsonlPath.endsWith('.jsonl')
    ? jsonlPath.slice(0, -'.jsonl'.length) + '.time-consume-waterfall.json'
    : `${jsonlPath}.time-consume-waterfall.json`
}

function currentSourceSizes(jsonlPath) {
  const primary = jsonlPath ? safeSize(jsonlPath) : 0
  const mobius = jsonlPath ? safeSize(mobiusJsonlPathOf(jsonlPath)) : 0
  return { primary, mobius }
}

function safeSize(filePath) {
  if (!filePath) return 0
  try {
    return fs.existsSync(filePath) ? fs.statSync(filePath).size : 0
  } catch {
    return 0
  }
}

function safeMkdir(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
}

function loadCache(cachePath) {
  if (!cachePath || !fs.existsSync(cachePath)) return null
  try {
    const raw = fs.readFileSync(cachePath, 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    if (Number(parsed.version) !== TIME_CONSUME_WATERFALL_VERSION) return null
    return parsed
  } catch {
    return null
  }
}

function saveCache(cachePath, cache) {
  if (!cachePath) return
  try {
    safeMkdir(cachePath)
    const tmp = `${cachePath}.tmp-${process.pid}-${Date.now()}`
    fs.writeFileSync(tmp, `${JSON.stringify(cache, null, 2)}\n`)
    fs.renameSync(tmp, cachePath)
  } catch (error) {
    console.warn(`[time-consume-waterfall] save cache failed: ${error.message}`)
  }
}

function parseEntryTimestampMs(entry) {
  const candidates = [
    entry?.timestamp,
    entry?.created_at,
    entry?.payload?.timestamp,
    entry?.message?.created_at,
    entry?.mobius?.captured_at,
  ]
  for (const raw of candidates) {
    if (!raw) continue
    const ms = new Date(raw).getTime()
    if (Number.isFinite(ms)) return ms
  }
  return null
}

function normalizeCallId(value) {
  return value == null ? null : String(value)
}

function callIdOfPayload(payload) {
  return normalizeCallId(payload?.call_id || payload?.id || payload?.tool_call_id || payload?.tool_use_id)
}

function callNameOfPayload(payload) {
  return String(payload?.name || payload?.tool_name || payload?.action?.type || 'tool')
}

/*
 * Check whether an entry payload mentions declare_job_done, preferring the raw JSON line to avoid
 * re-stringifying multi-megabyte image payloads.
 */
function containsJobDoneKeyword(payload, rawJson = null) {
  if (typeof rawJson === 'string') return rawJson.includes(JOB_DONE_KEYWORD)
  if (!payload || typeof payload !== 'object') return false
  try {
    return JSON.stringify(payload).includes(JOB_DONE_KEYWORD)
  } catch {
    return false
  }
}

/*
 * Detach a small substring from a multi-megabyte parent JSON string so V8 SlicedString references
 * do not keep dead image payloads pinned in the heap.
 */
function detachString(value) {
  if (typeof value !== 'string' || value.length === 0) return value
  return Buffer.from(value, 'utf8').toString('utf8')
}

/*
 * Fast-path classifier for raw JSONL lines so multi-megabyte non-event rows (compacted snapshots,
 * MCP item_completed screenshots) and giant tool-output image rows do not force full JSON.parse.
 * Returns null when the caller should fall back to normal JSON.parse + eventsFromEntry.
 */
function tryExtractEventsFromLargeRawLine(rawJson, lineNo, defaultSource = 'history') {
  // 拷贝前 600 字节成独立短串, 避免正则匹配出的 SlicedString 把几 MB 的 rawJson 钉在堆里
  // Detach the 600-byte header so regex captures cannot pin multi-MB rawJson via V8 SlicedStrings
  const head = detachString(rawJson.slice(0, 600))
  // 跳过已知不产耗时事件的条目类型 (compacted / item_completed / token_count / token_usage_record 等)
  // Skip record types known to emit zero waterfall events (compacted, item_completed, token_count, etc.)
  if (
    head.includes('"type":"compacted"')
    || head.includes('"type":"token_usage_record"')
    || head.includes('"type":"world_state"')
    || head.includes('"type":"turn_context"')
    || head.includes('"type":"session_meta"')
    || (head.includes('"type":"event_msg"') && (
      head.includes('"type":"item_completed"')
      || head.includes('"type":"token_count"')
      || head.includes('"type":"thread_settings_applied"')
    ))
  ) {
    return []
  }

  // 超大 Codex tool output 行 (常见为 4-8MB base64 截图): 仅从 "output": 之前的头部抽元信息
  // Oversized Codex tool-output rows (typically 4-8MB base64 screenshots): parse only the prefix before "output":
  if (
    rawJson.length > LARGE_RAW_LINE_THRESHOLD
    && head.includes('"type":"response_item"')
    && (head.includes('"type":"custom_tool_call_output"') || head.includes('"type":"function_call_output"'))
    && !head.includes('"mobius":')
  ) {
    const outIdx = head.indexOf('"output":')
    const prefix = outIdx > 0 ? head.slice(0, outIdx) : head
    const tsMatch = prefix.match(/"timestamp"\s*:\s*"([^"]+)"/)
    const tsMs = tsMatch ? new Date(tsMatch[1]).getTime() : NaN
    if (Number.isFinite(tsMs)) {
      const callIdMatch = prefix.match(/"call_id"\s*:\s*"([^"]+)"/)
        || prefix.match(/"tool_call_id"\s*:\s*"([^"]+)"/)
        || prefix.match(/"tool_use_id"\s*:\s*"([^"]+)"/)
        || prefix.match(/"id"\s*:\s*"([^"]+)"/)
      const nameMatch = prefix.match(/"name"\s*:\s*"([^"]+)"/)
        || prefix.match(/"tool_name"\s*:\s*"([^"]+)"/)
      return [{
        tsMs,
        lineNo,
        source: defaultSource,
        type: 'tool_end',
        callId: callIdMatch ? detachString(callIdMatch[1]) : null,
        toolName: nameMatch ? detachString(nameMatch[1]) : 'tool',
        jobDone: rawJson.includes(JOB_DONE_KEYWORD),
      }]
    }
  }
  return null
}

/*
 * Extract lightweight waterfall events directly from one raw JSONL line and discard the parsed
 * object immediately so peak heap stays O(1 row) regardless of total session size.
 */
function eventsFromRawLine(rawJson, lineNo = null, defaultSource = 'history') {
  if (typeof rawJson !== 'string' || !rawJson) return []
  const fast = tryExtractEventsFromLargeRawLine(rawJson, lineNo, defaultSource)
  if (fast !== null) return fast
  let entry
  try {
    entry = JSON.parse(rawJson)
  } catch {
    return []
  }
  if (!entry || typeof entry !== 'object') return []
  const source = defaultSource === 'history'
    ? (entry?.mobius?.backend || 'history')
    : defaultSource
  return eventsFromEntry(entry, lineNo, source, rawJson)
}

function contentBlocks(entry) {
  const content = entry?.message?.content || entry?.payload?.content
  return Array.isArray(content) ? content : []
}

function eventsFromEntry(entry, lineNo = null, source = 'history', rawJson = null) {
  const tsMs = parseEntryTimestampMs(entry)
  if (!Number.isFinite(tsMs)) return []
  const base = { tsMs, lineNo, source }
  const events = []

  if (entry?.type === 'event_msg') {
    const payload = entry.payload || {}
    if (payload.type === 'task_started') events.push({ ...base, type: 'model_start' })
    if (payload.type === 'task_complete' || payload.type === 'turn/end') events.push({ ...base, type: 'model_end' })
    if (payload.type === 'agent_message') events.push({ ...base, type: 'model_observed' })
    if (payload.type === 'patch_apply_end' || payload.type === 'web_search_end') {
      events.push({
        ...base,
        type: 'tool_end',
        callId: callIdOfPayload(payload),
        toolName: callNameOfPayload(payload),
        jobDone: containsJobDoneKeyword(payload, rawJson),
      })
    }
    return events
  }

  if (entry?.type === 'response_item') {
    const payload = entry.payload || {}
    if (payload.type === 'message') {
      if (payload.role === 'user') events.push({ ...base, type: 'user_start' })
      if (payload.role === 'assistant') events.push({ ...base, type: 'model_observed' })
    }
    if (payload.type === 'reasoning') events.push({ ...base, type: 'model_observed' })
    if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
      events.push({
        ...base,
        type: 'tool_start',
        callId: callIdOfPayload(payload),
        toolName: callNameOfPayload(payload),
        jobDone: containsJobDoneKeyword(payload, rawJson),
      })
    }
    if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
      events.push({
        ...base,
        type: 'tool_end',
        callId: callIdOfPayload(payload),
        toolName: callNameOfPayload(payload),
        jobDone: containsJobDoneKeyword(payload, rawJson),
      })
    }
    return events
  }

  if (entry?.type === 'assistant') {
    const blocks = contentBlocks(entry)
    if (blocks.some((block) => block?.type === 'text' || block?.type === 'thinking' || block?.type === 'reasoning')) {
      events.push({ ...base, type: 'model_observed' })
    }
    for (const block of blocks) {
      if (block?.type === 'tool_use') {
        events.push({
          ...base,
          type: 'tool_start',
          callId: normalizeCallId(block.id || block.call_id),
          toolName: callNameOfPayload(block),
          jobDone: containsJobDoneKeyword(block),
        })
      }
    }
    if (!events.length) events.push({ ...base, type: 'model_observed' })
    return events
  }

  if (entry?.type === 'user') {
    const blocks = contentBlocks(entry)
    const toolResults = blocks.filter((block) => block?.type === 'tool_result')
    if (toolResults.length) {
      for (const block of toolResults) {
        events.push({
          ...base,
          type: 'tool_end',
          callId: normalizeCallId(block.tool_use_id || block.call_id || block.id),
          toolName: 'tool',
        })
      }
      return events
    }
    events.push({ ...base, type: 'user_start' })
    return events
  }

  return events
}

function createEmptyCache(jsonlPath, nowMs) {
  return {
    version: TIME_CONSUME_WATERFALL_VERSION,
    jsonlPath: jsonlPath || null,
    startAtMs: null,
    lastUpdatedAtMs: nowMs,
    lastLineCount: 0,
    sourceSizes: currentSourceSizes(jsonlPath),
    totalMs: 0,
    segments: [],
    modelStartMs: null,
    modelStartOffsetMs: null,
    modelLastObservedMs: null,
    activeTools: {},
    toolPhaseStartMs: null,
    toolPhaseStartOffsetMs: null,
  }
}

function addSegment(state, segment) {
  const start = Number(segment.startAtMs)
  const end = Number(segment.endAtMs)
  const durationMs = end - start
  if (!Number.isFinite(durationMs) || durationMs < 0 || (durationMs < MIN_STEP_MS && !segment.jobDone)) return
  if (state.startAtMs == null) state.startAtMs = start
  const startOffsetMs = Math.max(0, Number(segment.startOffsetMs) || 0)
  state.segments.push({
    ...segment,
    durationMs,
    startOffsetMs,
    open: false,
  })
  const timelineDurationMs = segment.jobDone && durationMs < 1 ? 1 : durationMs
  state.totalMs = Math.max(state.totalMs, startOffsetMs + timelineDurationMs)
}

function closeModelSegment(state, endMs, event) {
  if (state.modelStartMs == null) return
  const safeEndMs = endMs == null
    ? state.modelLastObservedMs
    : (Number.isFinite(Number(endMs)) ? Number(endMs) : state.modelLastObservedMs)
  if (safeEndMs != null) {
    addSegment(state, {
      kind: 'model',
      label: '模型推理',
      startAtMs: state.modelStartMs,
      endAtMs: safeEndMs,
      startOffsetMs: state.modelStartOffsetMs || 0,
      lineNo: event?.lineNo ?? null,
      source: event?.source ?? null,
    })
  }
  state.modelStartMs = null
  state.modelStartOffsetMs = null
  state.modelLastObservedMs = null
}

function startModelSegment(state, startMs) {
  if (state.modelStartMs == null && Object.keys(state.activeTools || {}).length === 0) {
    state.modelStartMs = startMs
    state.modelStartOffsetMs = state.totalMs
    state.modelLastObservedMs = null
  }
}

function absorbEventMeta(state, event) {
  if (!event) return
  if (state.startAtMs != null && event.tsMs < state.startAtMs) return

  if (event.type === 'user_start') {
    if (state.modelStartMs != null && state.modelLastObservedMs != null) {
      closeModelSegment(state, state.modelLastObservedMs, event)
    } else {
      state.modelStartMs = null
      state.modelStartOffsetMs = null
      state.modelLastObservedMs = null
    }
    startModelSegment(state, event.tsMs)
    return
  }

  if (event.type === 'model_start') {
    if (state.modelStartMs != null && state.modelLastObservedMs != null) {
      closeModelSegment(state, state.modelLastObservedMs, event)
    }
    state.modelStartMs = event.tsMs
    state.modelStartOffsetMs = state.totalMs
    state.modelLastObservedMs = null
    return
  }

  if (event.type === 'model_observed') {
    startModelSegment(state, event.tsMs)
    state.modelLastObservedMs = event.tsMs
    return
  }

  if (event.type === 'tool_start') {
    closeModelSegment(state, event.tsMs, event)
    if (Object.keys(state.activeTools || {}).length === 0) {
      state.toolPhaseStartMs = event.tsMs
      state.toolPhaseStartOffsetMs = state.totalMs
    }
    const callId = event.callId || `anonymous:${event.source || 'history'}:${event.lineNo || event.tsMs}`
    const phaseStartMs = state.toolPhaseStartMs == null ? event.tsMs : state.toolPhaseStartMs
    const phaseStartOffsetMs = state.toolPhaseStartOffsetMs == null ? state.totalMs : state.toolPhaseStartOffsetMs
    state.activeTools = state.activeTools || {}
    state.activeTools[callId] = {
      callId,
      toolName: event.toolName || 'tool',
      startAtMs: event.tsMs,
      startOffsetMs: phaseStartOffsetMs + Math.max(0, event.tsMs - phaseStartMs),
      lineNo: event.lineNo ?? null,
      source: event.source ?? null,
      jobDone: !!event.jobDone,
    }
    return
  }

  if (event.type === 'tool_end') {
    const callId = event.callId
    const active = callId ? state.activeTools?.[callId] : null
    if (active) {
      addSegment(state, {
        kind: 'tool',
        label: '工具调用',
        startAtMs: active.startAtMs,
        endAtMs: event.tsMs,
        startOffsetMs: active.startOffsetMs,
        lineNo: active.lineNo,
        source: active.source,
        toolName: active.toolName,
        jobDone: !!(active.jobDone || event.jobDone),
      })
      delete state.activeTools[callId]
    }
    if (Object.keys(state.activeTools || {}).length === 0) {
      state.toolPhaseStartMs = null
      state.toolPhaseStartOffsetMs = null
      startModelSegment(state, event.tsMs)
    }
    return
  }

  if (event.type === 'model_end') {
    closeModelSegment(state, event.tsMs, event)
  }
}

function absorbEvents(state, events, nowMs) {
  const ordered = [...events]
    .flatMap((entry, index) => {
      const source = entry?.mobius?.backend || 'history'
      return eventsFromEntry(entry, index + 1, source).map((meta, order) => ({ meta, order }))
    })
    .sort((a, b) => {
      if (a.meta.tsMs !== b.meta.tsMs) return a.meta.tsMs - b.meta.tsMs
      const sa = a.meta.source || ''
      const sb = b.meta.source || ''
      if (sa !== sb) return sa === 'primary' ? -1 : 1
      if (a.meta.lineNo !== b.meta.lineNo) return a.meta.lineNo - b.meta.lineNo
      return a.order - b.order
    })

  for (const item of ordered) {
    absorbEventMeta(state, item.meta)
  }
  state.lastLineCount += events.length

  return state
}

function responseFromState(state, nowMs, jsonlPath, mutated) {
  const segments = [...state.segments]
    .sort((a, b) => {
      if (a.startOffsetMs !== b.startOffsetMs) return a.startOffsetMs - b.startOffsetMs
      if (a.startAtMs !== b.startAtMs) return a.startAtMs - b.startAtMs
      return a.endAtMs - b.endAtMs
    })
    .map((segment) => ({
      kind: segment.kind,
      label: segment.label,
      start_at: new Date(segment.startAtMs).toISOString(),
      end_at: new Date(segment.endAtMs).toISOString(),
      start_offset_ms: segment.startOffsetMs,
      duration_ms: segment.durationMs,
      line_no: segment.lineNo,
      source: segment.source,
      tool_name: segment.toolName || null,
      job_done: !!segment.jobDone,
      open: !!segment.open,
    }))

  return {
    session_id: state.sessionId || null,
    jsonl_path: jsonlPath || null,
    start_at: state.startAtMs == null ? null : new Date(state.startAtMs).toISOString(),
    updated_at: new Date(nowMs).toISOString(),
    ignored_under_ms: MIN_STEP_MS,
    total_ms: state.totalMs,
    line_count: state.lastLineCount,
    segments,
    cache: {
      version: TIME_CONSUME_WATERFALL_VERSION,
      line_count: state.lastLineCount,
      start_at: state.startAtMs == null ? null : new Date(state.startAtMs).toISOString(),
      updated_at: new Date(nowMs).toISOString(),
      source_sizes: state.sourceSizes,
      mutated: !!mutated,
    },
  }
}

/*
 * Rebuild waterfall state by streaming stored rows via SQLite cursor so multi-GB sessions never
 * load all JSON entries into V8 heap at once. Falls back to backend.getHistory only for synthetic
 * test backends whose history is not in agent-history-store.db.
 */
function rebuildStateFromHistory(backend, sessionId, jsonlPath, nowMs) {
  const state = createEmptyCache(jsonlPath, nowMs)
  state.sessionId = sessionId
  state.sourceSizes = currentSourceSizes(jsonlPath)

  const ordered = []
  let streamedRows = 0
  let storeAvailable = false
  try {
    const hs = historyStore()
    if (typeof hs?.iterateStoredEntries === 'function') {
      storeAvailable = true
      const containDequeueEvent = typeof backend?.containDequeueEvent === 'function'
        ? backend.containDequeueEvent.bind(backend)
        : undefined
      // ✨ 核心: 游标逐行抽取轻量耗时元数据 (~100B/条), 立即释放原始大行, 杜绝 4GB V8 OOM
      // ✨ Core: stream tiny timing metadata per row via cursor so raw multi-MB rows are freed immediately
      const res = hs.iterateStoredEntries(
        sessionId,
        jsonlPath,
        (row, index) => {
          const metas = eventsFromRawLine(row.json, index + 1, 'history')
          for (let order = 0; order < metas.length; order += 1) {
            ordered.push({ meta: metas[order], order })
          }
        },
        { containDequeueEvent },
      )
      streamedRows = res.total
      if (res.sentinel > 0) {
        state.sourceSizes = {
          ...state.sourceSizes,
          primary: res.sentinel,
        }
      }
    }
  } catch {
    storeAvailable = false
  }

  if (streamedRows > 0) {
    ordered.sort((a, b) => {
      if (a.meta.tsMs !== b.meta.tsMs) return a.meta.tsMs - b.meta.tsMs
      const sa = a.meta.source || ''
      const sb = b.meta.source || ''
      if (sa !== sb) return sa === 'primary' ? -1 : 1
      if (a.meta.lineNo !== b.meta.lineNo) return a.meta.lineNo - b.meta.lineNo
      return a.order - b.order
    })
    for (const item of ordered) {
      absorbEventMeta(state, item.meta)
    }
    state.lastLineCount += streamedRows
    return state
  }

  // 仅当历史库为空 (如单测 mock backend) 且文件体积可控时, 回退到 backend.getHistory
  // Fall back to backend.getHistory only when the history store has no rows (e.g. unit-test mocks)
  if (!storeAvailable || streamedRows === 0) {
    const history = typeof backend?.getHistory === 'function'
      ? (backend.getHistory(sessionId, {
        maxLines: Number.MAX_SAFE_INTEGER,
        exactTotalMaxBytes: Number.MAX_SAFE_INTEGER,
      }) || {})
      : {}
    const entries = Array.isArray(history.entries) ? history.entries : []
    absorbEvents(state, entries, nowMs)
  }
  return state
}

/*
 * Stream complete newline-terminated lines appended after startSize in bounded 256 KB chunks.
 * Returns extracted lightweight events and the exact byte offset of the last newline so partial
 * writes are deferred to the next poll instead of triggering a full rebuild.
 */
function readAppendedEvents(jsonlPath, startSize, sourceLabel) {
  if (!jsonlPath || !fs.existsSync(jsonlPath)) {
    return { items: [], lineCount: 0, endOffset: startSize }
  }
  let stat
  try {
    stat = fs.statSync(jsonlPath)
  } catch {
    return { items: [], lineCount: 0, endOffset: startSize }
  }
  if (stat.size <= startSize) {
    return { items: [], lineCount: 0, endOffset: Math.min(startSize, stat.size) }
  }

  const items = []
  let lineCount = 0
  let endOffset = startSize
  let fd
  try {
    fd = fs.openSync(jsonlPath, 'r')
    let pos = Math.max(0, startSize)
    let carryChunks = []
    while (pos < stat.size) {
      const want = Math.min(STREAM_CHUNK_BYTES, stat.size - pos)
      const buf = Buffer.alloc(want)
      const n = fs.readSync(fd, buf, 0, want, pos)
      if (n <= 0) break
      const sub = n === want ? buf : buf.subarray(0, n)
      let from = 0
      let nl = sub.indexOf(10, from)
      if (nl < 0) {
        carryChunks.push(sub)
        pos += n
        continue
      }
      while (nl >= 0) {
        let lineBuf
        if (carryChunks.length > 0) {
          if (nl > from) carryChunks.push(sub.subarray(from, nl))
          lineBuf = Buffer.concat(carryChunks)
          carryChunks = []
        } else {
          lineBuf = sub.subarray(from, nl)
        }
        const rawLine = lineBuf.toString('utf8').trim()
        if (rawLine) {
          lineCount += 1
          const metas = eventsFromRawLine(rawLine, null, sourceLabel)
          for (let order = 0; order < metas.length; order += 1) {
            items.push({ meta: metas[order], order })
          }
        }
        endOffset = pos + nl + 1
        from = nl + 1
        nl = sub.indexOf(10, from)
      }
      if (from < sub.length) {
        carryChunks = [sub.subarray(from)]
      }
      pos += n
    }
    return { items, lineCount, endOffset }
  } catch {
    return { items: [], lineCount: 0, endOffset: startSize }
  } finally {
    if (fd != null) {
      try { fs.closeSync(fd) } catch {}
    }
  }
}

function appendFromDisk(state, jsonlPath, nowMs) {
  const previousSizes = state.sourceSizes || { primary: 0, mobius: 0 }
  const primaryRes = readAppendedEvents(jsonlPath, previousSizes.primary || 0, 'primary')
  const mobiusPath = mobiusJsonlPathOf(jsonlPath)
  const mobiusRes = readAppendedEvents(mobiusPath, previousSizes.mobius || 0, 'mobius')
  const addedLines = primaryRes.lineCount + mobiusRes.lineCount
  const normalized = primaryRes.items.concat(mobiusRes.items)
  if (!addedLines) {
    // 尾部尚无完整换行 (agent 正在写半行): 保留旧书签等下次轮询, 不推进到半行中段
    // Trailing bytes have no complete newline yet: keep the previous offset until the line finishes
    state.sourceSizes = {
      primary: primaryRes.endOffset,
      mobius: mobiusRes.endOffset,
    }
    return state
  }
  normalized.sort((a, b) => {
    if (a.meta.tsMs !== b.meta.tsMs) return a.meta.tsMs - b.meta.tsMs
    const sa = a.meta.source || ''
    const sb = b.meta.source || ''
    if (sa !== sb) return sa === 'primary' ? -1 : 1
    return a.order - b.order
  })

  for (const item of normalized) {
    absorbEventMeta(state, item.meta)
  }
  state.lastLineCount += addedLines
  state.sourceSizes = {
    primary: primaryRes.endOffset,
    mobius: mobiusRes.endOffset,
  }
  return state
}

function timeConsumeWaterfallFromBackend(backend, sessionId, opts = {}) {
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now()
  const jsonlPath = agentJsonlPathOf(backend, sessionId)
  if (!jsonlPath) {
    return {
      session_id: sessionId || null,
      jsonl_path: null,
      start_at: null,
      updated_at: new Date(nowMs).toISOString(),
      ignored_under_ms: MIN_STEP_MS,
      total_ms: 0,
      line_count: 0,
      segments: [],
      cache: null,
    }
  }

  const cachePath = timeConsumeWaterfallCachePathOf(jsonlPath)
  const cached = loadCache(cachePath)
  const currentSizes = currentSourceSizes(jsonlPath)
  let state = cached && typeof cached === 'object'
    ? { ...cached }
    : null

  if (!state || state.version !== TIME_CONSUME_WATERFALL_VERSION) {
    state = rebuildStateFromHistory(backend, sessionId, jsonlPath, nowMs)
    state.sessionId = sessionId
    state.sourceSizes = state.sourceSizes || currentSizes
    state.lastUpdatedAtMs = nowMs
    saveCache(cachePath, state)
    return responseFromState(state, nowMs, jsonlPath, true)
  }

  if (
    (state.sourceSizes?.primary != null && currentSizes.primary < state.sourceSizes.primary)
    || (state.sourceSizes?.mobius != null && currentSizes.mobius < state.sourceSizes.mobius)
  ) {
    state = rebuildStateFromHistory(backend, sessionId, jsonlPath, nowMs)
    state.sessionId = sessionId
    state.sourceSizes = state.sourceSizes || currentSizes
    state.lastUpdatedAtMs = nowMs
    saveCache(cachePath, state)
    return responseFromState(state, nowMs, jsonlPath, true)
  }

  state.sessionId = sessionId
  state.sourceSizes = state.sourceSizes || currentSizes
  const previousLineCount = Number(state.lastLineCount || 0)
  if (currentSizes.primary > (state.sourceSizes.primary || 0) || currentSizes.mobius > (state.sourceSizes.mobius || 0)) {
    state = appendFromDisk(state, jsonlPath, nowMs)
    const mutated = state.lastLineCount !== previousLineCount
    if (mutated) {
      state.lastUpdatedAtMs = nowMs
      saveCache(cachePath, state)
    }
    return responseFromState(state, nowMs, jsonlPath, mutated)
  }

  state.sourceSizes = currentSizes
  state.lastUpdatedAtMs = nowMs
  return responseFromState(state, nowMs, jsonlPath, false)
}

function clearTimeConsumeWaterfallForBackend(backend, sessionId, opts = {}) {
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now()
  const jsonlPath = agentJsonlPathOf(backend, sessionId)
  if (!jsonlPath) {
    return {
      session_id: sessionId || null,
      jsonl_path: null,
      start_at: new Date(nowMs).toISOString(),
      updated_at: new Date(nowMs).toISOString(),
      ignored_under_ms: MIN_STEP_MS,
      total_ms: 0,
      line_count: 0,
      segments: [],
      cache: null,
    }
  }

  const cachePath = timeConsumeWaterfallCachePathOf(jsonlPath)
  const reset = {
    version: TIME_CONSUME_WATERFALL_VERSION,
    sessionId,
    jsonlPath,
    startAtMs: nowMs,
    lastUpdatedAtMs: nowMs,
    lastLineCount: 0,
    sourceSizes: currentSourceSizes(jsonlPath),
    totalMs: 0,
    segments: [],
    modelStartMs: null,
    modelStartOffsetMs: null,
    modelLastObservedMs: null,
    activeTools: {},
    toolPhaseStartMs: null,
    toolPhaseStartOffsetMs: null,
  }
  saveCache(cachePath, reset)
  return responseFromState(reset, nowMs, jsonlPath, true)
}

module.exports = {
  TIME_CONSUME_WATERFALL_VERSION,
  timeConsumeWaterfallCachePathOf,
  timeConsumeWaterfallFromBackend,
  clearTimeConsumeWaterfallForBackend,
}
