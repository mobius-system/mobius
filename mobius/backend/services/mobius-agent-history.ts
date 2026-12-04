/**
 * mobius-agent-history.ts — 会话历史存储 (agent-history-store.db) 的唯一入口.
 *
 * 取代旧 services/mobius-jsonl.ts (双轨 jsonl 读写全家). 变化:
 *  - .mobius.jsonl 不再被写入: 原四类写入 (user_input/final_prompt、task_state 快照、
 *    recent_error、compact) 全部直写本库; 旧文件冻结为一次性迁移源 (backfill 读一次).
 *  - 分组规则 "写入即开组": 只有发送链路写入的 user_input/compact 卡开新轮
 *    (排除 Blackboard / running-flag 两种系统提醒串), 其余一切条目 (原生轨全部、
 *    task_state、recent_error) 归当前组 (最新组).
 *  - 更新模型 "用前必同步": syncSession 从书签 (已读字节) 读原生 jsonl 到 EOF;
 *    groups/entries API、SSE 订阅、直写、错误扫描的开头都调它.
 *    jsonl 只 append → 书签只前进 → 永不重复读, 天然幂等.
 *
 * 铁律: 数据层只认 id + version; 组元数据创建后不可变 (entry_count == version).
 */
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as watcher from './jsonl-watcher';
import {
  applyTaskCalls,
  buildTaskStateFromJsonl,
  extractTaskReminderSnapshot,
  extractTaskToolCalls,
  taskRecordsSorted,
  taskSnapshotSignature,
  type TaskRecord,
} from './task-state-reducer';
import { DB_PATH } from '../config';
import { MOBIUS_KIND, kindOpensRound } from './mobius-kinds';
import { historyEntryImageAt, projectHistoryEntryImages } from './history-image-payload';
import { initializeSearchIndex } from './search/index';
// [legacy-migration] 懒迁移叶子模块 (冻结 .mobius.jsonl → 本库).
// 全部会话迁移完成后: 删除该文件 + 本文件里 grep [legacy-migration] 的调用点.
import { loadLegacyBackfill, type LegacyBackfill } from './mobius-agent-history-legacy';

// 系统提醒排除串: 这两类提醒走发送链路写入 (套 user 壳) 但不是人类提问, 不开新轮.
// 文案唯一事实源在前端 jsonl-round-helpers.ts 的同名常量, 改动须两处同步.
const BLACKBOARD_MARKER = '[Research Blackboard 更新提醒]';
const RUNNING_FLAG_MARKER = 'It seems that the running flag is still present';

const MOBIUS_ENTRY_SCHEMA_VERSION = 1;
// backfill 一次事务的最大条目数: 控制长事务对事件循环的占用.
const SCAN_CHUNK_ENTRIES = 5000;

const STORE_PATH = process.env.MOBIUS_AGENT_HISTORY_STORE_PATH
  || path.join(path.dirname(DB_PATH), 'agent-history-store.db');

// ── 连接与表 ─────────────────────────────────────────────────────────────

let _db: Database.Database | null = null;
let _stmts: ReturnType<typeof buildStatements> | null = null;

function buildStatements(db: Database.Database) {
  return {
    getState: db.prepare('SELECT * FROM ingest_state WHERE session_id = ?'),
    insertState: db.prepare('INSERT INTO ingest_state (session_id, primary_path) VALUES (?, ?)'),
    insertRound: db.prepare(`INSERT INTO rounds (session_id, group_seq, round_opener_uuid, round_opener_ts, user_summary, entry_count, created_at)
                             VALUES (?, ?, ?, ?, ?, ?, ?)`),
    getRound: db.prepare('SELECT * FROM rounds WHERE session_id = ? AND group_seq = ?'),
    getEntry: db.prepare('SELECT json FROM entries WHERE session_id = ? AND uuid = ? LIMIT 1'),
    getGroupOpener: db.prepare('SELECT uuid, json FROM entries WHERE session_id = ? AND group_seq = ? AND round_opener = 1 ORDER BY seq_in_group ASC LIMIT 1'),
    updateRoundCount: db.prepare('UPDATE rounds SET entry_count = ? WHERE session_id = ? AND group_seq = ?'),
    listRounds: db.prepare('SELECT * FROM rounds WHERE session_id = ? ORDER BY group_seq ASC'),
    insertEntry: db.prepare(`INSERT OR IGNORE INTO entries (session_id, uuid, seq, group_seq, seq_in_group, round_opener, origin, ts, json)
                             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    updateEntryGroup: db.prepare('UPDATE entries SET group_seq = ?, seq_in_group = ? WHERE session_id = ? AND uuid = ?'),
    listGroupEntries: db.prepare('SELECT uuid, json, round_opener FROM entries WHERE session_id = ? AND group_seq = ? ORDER BY seq_in_group ASC'),
    listGroupEntriesDesc: db.prepare('SELECT uuid, json FROM entries WHERE session_id = ? AND group_seq = ? ORDER BY seq_in_group DESC'),
    listSessionEntriesAsc: db.prepare('SELECT seq, json FROM entries WHERE session_id = ? ORDER BY seq ASC'),
    listSessionEntriesDesc: db.prepare('SELECT seq, json FROM entries WHERE session_id = ? ORDER BY seq DESC'),
    lastEntry: db.prepare('SELECT json FROM entries WHERE session_id = ? ORDER BY seq DESC LIMIT 1'),
    deleteState: db.prepare('DELETE FROM ingest_state WHERE session_id = ?'),
    getSessionByPath: db.prepare('SELECT session_id FROM ingest_state WHERE primary_path = ? LIMIT 1'),
    deleteRounds: db.prepare('DELETE FROM rounds WHERE session_id = ?'),
    deleteEntries: db.prepare('DELETE FROM entries WHERE session_id = ?'),
  };
}

function openStore(): Database.Database {
  if (_db) return _db;
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  _db = new Database(STORE_PATH);
  // 初始化失败必须关连接并清空 _db — 否则毒化单例: _db 在但 _stmts 为 null,
  // 后续 S() 全部返回 null, 所有查询静默炸掉还查不出原因。
  // On init failure close and clear _db — a poisoned singleton (handle set,
  // statements null) makes every later S() return null with no clue why.
  try {
  _db.pragma('journal_mode = WAL');
  // 多 worker 共用一个库: 写事务必须 BEGIN IMMEDIATE (见本文件所有 tx.immediate()).
  // busy_timeout 只对"取写锁"生效; 若事务先读后写, SQLite 会立刻抛 SQLITE_BUSY_SNAPSHOT,
  // 繁忙时用户消息卡写不进库, 对话菜单就少一条提问.
  // Workers share one store: write transactions must BEGIN IMMEDIATE (all tx.immediate()
  // below). busy_timeout only covers lock acquisition; a deferred read-then-write raises
  // SQLITE_BUSY_SNAPSHOT at once, which silently dropped user message cards when busy.
  // 默认 3000ms; 后台索引进程可设 MOBIUS_AGENT_HISTORY_BUSY_TIMEOUT=0, 争锁立即让位给聊天保存.
  // 3000ms by default; a background indexer may set the env var to 0 so it yields the lock
  // immediately instead of making the chat path wait.
  const busyTimeoutMs = Number(process.env.MOBIUS_AGENT_HISTORY_BUSY_TIMEOUT);
  _db.pragma(`busy_timeout = ${Number.isFinite(busyTimeoutMs) && busyTimeoutMs >= 0 ? busyTimeoutMs : 3000}`);
  _db.exec(`
    CREATE TABLE IF NOT EXISTS ingest_state (
      session_id            TEXT PRIMARY KEY,
      primary_path          TEXT NOT NULL,
      primary_read_bytes    INTEGER NOT NULL DEFAULT 0,
      legacy_read_bytes     INTEGER NOT NULL DEFAULT 0,
      session_version       INTEGER NOT NULL DEFAULT 0,
      last_group_seq        INTEGER NOT NULL DEFAULT 0,
      next_seq              INTEGER NOT NULL DEFAULT 1,
      pending_round_openers TEXT NOT NULL DEFAULT '[]',
      error                 TEXT,
      last_synced_at        TEXT
    );
    CREATE TABLE IF NOT EXISTS rounds (
      session_id        TEXT NOT NULL,
      group_seq         INTEGER NOT NULL,
      round_opener_uuid TEXT,
      round_opener_ts   INTEGER,
      user_summary      TEXT NOT NULL DEFAULT '',
      entry_count       INTEGER NOT NULL DEFAULT 0,
      created_at        TEXT,
      PRIMARY KEY (session_id, group_seq)
    );
    CREATE TABLE IF NOT EXISTS entries (
      session_id   TEXT NOT NULL,
      uuid         TEXT NOT NULL,
      seq          INTEGER NOT NULL,
      group_seq    INTEGER,
      seq_in_group INTEGER,
      round_opener INTEGER NOT NULL DEFAULT 0,
      origin       TEXT NOT NULL,
      ts           INTEGER,
      json         TEXT NOT NULL,
      PRIMARY KEY (session_id, uuid)
    );
    CREATE INDEX IF NOT EXISTS idx_entries_group ON entries (session_id, group_seq, seq_in_group);
    -- seq 游标分页读 (转接文档等整会话流式消费方) 走这个索引, 否则每页都全扫该会话
    -- Paged seq-cursor reads (transfer digests etc.) need this index, else every page scans
    CREATE INDEX IF NOT EXISTS idx_entries_session_seq ON entries (session_id, seq);
  `);
  _stmts = buildStatements(_db);
  initializeSearchIndex(_db);
  } catch (e) {
    try { _db.close(); } catch {}
    _db = null;
    _stmts = null;
    throw e;
  }
  return _db;
}

export function historyStorePath(): string {
  openStore();
  return STORE_PATH;
}

function S() {
  openStore();
  return _stmts!;
}

// ── 小工具 ───────────────────────────────────────────────────────────────

function parseTimestampMs(entry: any): number | null {
  const candidates = [entry?.timestamp, entry?.created_at, entry?.payload?.timestamp, entry?.message?.created_at];
  for (const raw of candidates) {
    if (!raw) continue;
    const ms = new Date(raw).getTime();
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

function safeParseJson(text: string): any {
  try { return JSON.parse(text); } catch { return null; }
}

function nowIso(): string {
  return new Date().toISOString();
}

// 组元数据摘要: 开组时刻算好, 之后永不变.
function summarizeUserText(text: string): string {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  return t.length > 80 ? `${t.slice(0, 80)}…` : t;
}

/*
 * Keeps the low-level writer compatible with callers that predate the explicit kind field. New
 * dispatch paths always pass a kind; this fallback is only for direct callers and old plugins.
 */
function fallbackPromptKind(content: unknown): string {
  const text = String(content || '').trim();
  if (text.includes(BLACKBOARD_MARKER)) return MOBIUS_KIND.blackboard;
  if (text.includes(RUNNING_FLAG_MARKER)) return MOBIUS_KIND.monitor;
  return text.startsWith('/compact') ? MOBIUS_KIND.userSpCommand : MOBIUS_KIND.user;
}

function entryUuidOf(entry: any, json: string): string {
  if (typeof entry?.uuid === 'string' && entry.uuid) return entry.uuid;
  // 原生行缺 uuid 时用内容哈希当稳定 id: 重扫同一条产出同 id, OR IGNORE 才能去重.
  return 'sha1:' + crypto.createHash('sha1').update(json).digest('hex');
}

// ── 条目构造 (从旧 mobius-jsonl.ts 平移; 前端按 entrypoint==='mobius' 识别) ──


/*
 * The fixed shape a dispatch caller hands to the store: one prompt, one card. Absent values are
 * built as null rather than omitted, so a caller that forgets a field produces a visibly empty
 * card instead of a quietly different schema.
 */
export interface MobiusPromptRecord {
  // Who sent it: service.session.messages (session page) / assistant.question / assistant.lifecycle-callback.
  source: string;
  // Card kind chosen by the caller, which knows the prompt's provenance.
  kind: string;
  // What gets stored and shown: the submitted text, including any header the frontend added.
  content: string;
  // The raw text the user typed, kept so the frontend can recall it into the composer.
  inputText: string | null;
  // The fully assembled prompt actually dispatched, when it differs from content.
  finalPrompt: string | null;
  requestId: string | null;
  turnNumber: number | null;
  userId: string | null;
  attachments: any | null;
  mentions: any | null;
  timestamp: string;
}

/*
 * What a caller supplies to buildMobiusPromptRecord. source, kind and content are required;
 * everything else defaults to null and the timestamp defaults to "now".
 */
export type MobiusPromptInput = Pick<MobiusPromptRecord, 'source' | 'kind' | 'content'> &
  Partial<Omit<MobiusPromptRecord, 'source' | 'kind' | 'content'>>;

/*
 * Single entry point for assembling a prompt record, so the dispatch callers (session message,
 * assistant question, lifecycle callback) cannot drift apart field by field.
 */
export function buildMobiusPromptRecord(input: MobiusPromptInput): MobiusPromptRecord {
  const content = String(input.content || '');
  return {
    source: input.source,
    // kind 由调用方给定, 构造器不推导: 来源是调用方才知道的事实
    // The kind is the caller's to give, never derived here: only the caller knows where it came from
    kind: input.kind,
    content,
    // 空值一律落成 null，让"忘了传"在卡片上看得见
    // Absent values land as null so a forgotten field is visible on the card
    inputText: input.inputText == null ? null : String(input.inputText),
    finalPrompt: input.finalPrompt || null,
    requestId: input.requestId || null,
    turnNumber: input.turnNumber != null && Number.isFinite(Number(input.turnNumber))
      ? Number(input.turnNumber)
      : null,
    userId: input.userId == null ? null : String(input.userId),
    attachments: input.attachments || null,
    mentions: input.mentions || null,
    timestamp: input.timestamp || nowIso(),
  };
}

function buildMobiusUserEntry({
  sessionId, agentSessionId, cwd, backendName, content, inputText, finalPrompt,
  requestId, turnNumber, source, userId, kind, timestamp, attachments, mentions, entryUuid,
}: Partial<MobiusPromptRecord> & {
  sessionId?: any; agentSessionId?: any; cwd?: any; backendName?: any;
} & CoreEntryRetryFields): any {
  const ts = timestamp || nowIso();
  const body = String(content || '');
  const typed = inputText == null ? null : String(inputText);
  // 新链路显式传 kind，旧直写调用按正文恢复原有开轮/提醒语义
  // New paths pass kind explicitly; legacy direct writes recover the old opener/reminder semantics
  const resolvedKind = (typeof kind === 'string' && kind) ? kind : fallbackPromptKind(body);
  return {
    parentUuid: null,
    isSidechain: false,
    promptId: crypto.randomUUID(),
    type: 'user',
    message: { role: 'user', content: body },
    uuid: entryUuid || crypto.randomUUID(),
    timestamp: ts,
    permissionMode: 'bypassPermissions',
    userType: 'external',
    entrypoint: 'mobius',
    cwd: cwd || null,
    sessionId: agentSessionId || sessionId,
    version: `mobius-jsonl/${MOBIUS_ENTRY_SCHEMA_VERSION}`,
    mobius: {
      schema_version: MOBIUS_ENTRY_SCHEMA_VERSION,
      source: source || 'session.send',
      kind: resolvedKind,
      backend: backendName || null,
      session_id: sessionId || null,
      agent_session_id: agentSessionId || null,
      user_id: userId || null,
      request_id: requestId || null,
      turn_number: turnNumber != null && Number.isFinite(Number(turnNumber)) ? Number(turnNumber) : null,
      input_text: typed,
      final_prompt: typeof finalPrompt === 'string' && finalPrompt ? finalPrompt : null,
      attachments: attachments || null,
      mentions: mentions || null,
      content_length: body.length,
      captured_at: ts,
    },
  };
}

function buildMobiusErrorEntry({
  sessionId, agentSessionId, cwd, backendName, error,
}: {
  sessionId?: any; agentSessionId?: any; cwd?: any; backendName?: any; error?: any;
}): any {
  const ts = error?.capturedAt || nowIso();
  const message = String(error?.message || '').slice(0, 4000);
  return {
    parentUuid: null,
    isSidechain: false,
    type: 'error',
    message: { role: 'error', content: message },
    uuid: crypto.randomUUID(),
    timestamp: ts,
    permissionMode: 'bypassPermissions',
    userType: 'external',
    entrypoint: 'mobius',
    cwd: cwd || null,
    sessionId: agentSessionId || sessionId,
    version: `mobius-jsonl/${MOBIUS_ENTRY_SCHEMA_VERSION}`,
    mobius: {
      schema_version: MOBIUS_ENTRY_SCHEMA_VERSION,
      source: 'agent.error_scan',
      kind: MOBIUS_KIND.recentError,
      backend: backendName || null,
      session_id: sessionId || null,
      agent_session_id: agentSessionId || null,
      raw_line: error?.rawLine || null,
      context_fingerprint: error?.contextFingerprint || null,
      captured_at: ts,
    },
  };
}

// 旧伴生文件路径推导已移至 mobius-agent-history-deprecated.ts (deprecatedMobiusJsonlPathOf).

// ── task_state 累积器 (从旧 mobius-jsonl.ts 平移; 快照改为写库) ─────────────

class TaskStateAccumulator {
  private states = new Map<string, { state: Map<string, TaskRecord>; lastSig: string; replayed: boolean }>()

  private ensure(jsonlPath: string) {
    let slot = this.states.get(jsonlPath);
    if (!slot) {
      slot = { state: buildTaskStateFromJsonl(jsonlPath), lastSig: '', replayed: true };
      this.states.set(jsonlPath, slot);
    }
    return slot;
  }

  // 处理一条原生 entry. 返回需要落库的快照 entry (无则 null).
  absorbPrimaryEntry(jsonlPath: string, rawLine: string): any | null {
    let entry: any;
    try { entry = JSON.parse(rawLine); } catch { return null; }

    const reminder = extractTaskReminderSnapshot(entry);
    if (reminder) {
      const slot = this.ensure(jsonlPath);
      slot.state.clear();
      for (const task of reminder) slot.state.set(task.id, task);
      slot.lastSig = '';
      return null;
    }

    const calls = extractTaskToolCalls(entry);
    if (calls.length === 0) return null;

    const slot = this.ensure(jsonlPath);
    if (!slot.replayed) applyTaskCalls(slot.state, calls);
    slot.replayed = false;

    const tasks = taskRecordsSorted(slot.state);
    const anchorUuid = typeof entry?.uuid === 'string' ? entry.uuid : null;
    const sig = taskSnapshotSignature(anchorUuid, tasks);
    if (!anchorUuid || sig === slot.lastSig) return null;
    slot.lastSig = sig;
    const ts = typeof entry.timestamp === 'string' && entry.timestamp ? entry.timestamp : nowIso();
    return {
      parentUuid: null,
      isSidechain: false,
      type: 'task_state',
      message: { role: 'user', content: '' },
      uuid: crypto.randomUUID(),
      timestamp: ts,
      permissionMode: 'bypassPermissions',
      userType: 'external',
      entrypoint: 'mobius',
      cwd: typeof entry.cwd === 'string' ? entry.cwd : null,
      sessionId: entry.sessionId || null,
      version: `mobius-jsonl/${MOBIUS_ENTRY_SCHEMA_VERSION}`,
      mobius: {
        schema_version: MOBIUS_ENTRY_SCHEMA_VERSION,
        source: 'task.reducer',
        kind: MOBIUS_KIND.taskState,
        anchor_uuid: anchorUuid,
        anchor_tool_use_id: calls[0]?.toolUseId || null,
        tasks,
        captured_at: nowIso(),
      },
    };
  }
}

const taskAccumulator = new TaskStateAccumulator();

// ── SSE 订阅 (事件 = 落库结果的投影; 没有订阅者就不发) ─────────────────────

export interface HistoryStoreEvent {
  type: 'group_created' | 'entries' | 'pending_opener';
  payload: {
    group?: any;
    group_id?: string;
    group_id_version?: number;
    entries?: any[];
    entry?: any;
  };
}

const subscribers = new Map<string, Set<(ev: HistoryStoreEvent) => void>>();

function emit(sessionId: string, ev: HistoryStoreEvent): void {
  const set = subscribers.get(sessionId);
  if (!set || set.size === 0) return;
  for (const fn of set) {
    try { fn(ev); } catch {}
  }
}

function subscribeSessionEvents(sessionId: string, listener: (ev: HistoryStoreEvent) => void): () => void {
  let set = subscribers.get(sessionId);
  if (!set) { set = new Set(); subscribers.set(sessionId, set); }
  set.add(listener);
  return () => {
    const cur = subscribers.get(sessionId);
    if (!cur) return;
    cur.delete(listener);
    if (cur.size === 0) subscribers.delete(sessionId);
  };
}

// ── 内部: 批次落库 ────────────────────────────────────────────────────────

export interface PendingRow {
  entry: any;
  json: string;
  origin: 'primary' | 'direct' | 'legacy';
  roundOpener: boolean;   // legacy 迁移源的开轮卡: 入库时顺带开新组
  ts: number | null;
}

interface CommitSink {
  newRounds: any[];                  // 本批新建的组元数据 (group_created 事件用)
  rowsByGroup: Map<number, any[]>;   // 本批插入的条目 (entries 事件用, 按组聚合)
}

function ensureGroupRow(sessionId: string, groupSeq: number): number {
  const st = S();
  const row = st.getRound.get(sessionId, groupSeq) as any;
  if (row) return row.entry_count;
  // 当前组行缺失 (0=pre 组首次落条目, 或异常空缺) → 建空行.
  st.insertRound.run(sessionId, groupSeq, null, null, '', 0, nowIso());
  return 0;
}

/*
 * Persists one scanned batch of jsonl rows inside a single transaction and fills the sink so the
 * caller can broadcast what was committed. A row marked roundOpener (legacy migration only) closes
 * the current group and opens the next one; every other row lands in the current group. Rows the
 * store already knew about (INSERT OR IGNORE reports no change) are skipped, so replays are safe.
 */
function commitBatch(sessionId: string, rows: PendingRow[], newBookmark: number, sink: CommitSink): void {
  // 没有新行也没有书签推进时无事可做，直接返回
  // Nothing to do without new rows and without bookmark progress
  if (rows.length === 0 && newBookmark < 0) return;
  const db = openStore();
  const st = S();
  const tx = db.transaction(() => {
    const state = st.getState.get(sessionId) as any;
    let gseq = state.last_group_seq || 0;
    // count = 当前组的下一个 seq_in_group; null = 本事务还没碰过组行 (避免空 pre 组被凭空建出).
    let count: number | null = null;
    let nextSeq = state.next_seq || 1;
    let version = state.session_version || 0;

    for (const row of rows) {
      const uuid = entryUuidOf(row.entry, row.json);
      // 迁移源的开轮卡走"开新组"分支，其余行归当前组
      // A migrated opener takes the "open a new group" branch, all other rows join the current one
      if (row.roundOpener) {
        // 迁移源的开轮卡: 先结清上一组的条数 (若本事务动过), 再开新组.
        if (count !== null) st.updateRoundCount.run(count, sessionId, gseq);
        gseq += 1;
        const summary = summarizeUserText(row.entry?.message?.content);
        st.insertRound.run(sessionId, gseq, uuid, row.ts, summary, 1, nowIso());
        const res = st.insertEntry.run(sessionId, uuid, nextSeq, gseq, 0, 1, row.origin, row.ts, row.json);
        nextSeq++;
        version++;
        // 只在真的插入了新行时推给前端，重扫不会重复广播
        // Only a genuinely inserted row is pushed, so a rescan never broadcasts twice
        if (res.changes === 1) {
          sink.newRounds.push({
            id: String(gseq), seq: gseq,
            opener_ts: row.ts != null ? new Date(row.ts).toISOString() : null,
            user_summary: summary, version: 1, entry_count: 1,
          });
          pushSinkRow(sink, gseq, row.entry, uuid);
        }
        count = 1;
        continue;
      }
      // 该组还没建行就补一个空行，避免 pre 组被凭空建出
      // Materialise the group row on first touch so an empty pre-group is never created
      if (count === null) count = ensureGroupRow(sessionId, gseq);
      const res = st.insertEntry.run(sessionId, uuid, nextSeq, gseq, count, 0, row.origin, row.ts, row.json);
      nextSeq++;
      if (res.changes === 1) {
        count++; version++;
        pushSinkRow(sink, gseq, row.entry, uuid);
      }
    }

    // ✨ 核心：本批全部落库后一次性写回摄取状态（书签 / 组序 / 版本），事务保证原子
    // ✨ Core: persist bookmark, group seq and version once per batch, atomically
    if (count !== null) st.updateRoundCount.run(count, sessionId, gseq);
    db.prepare('UPDATE ingest_state SET primary_read_bytes = ?, session_version = ?, last_group_seq = ?, next_seq = ?, last_synced_at = ? WHERE session_id = ?')
      .run(newBookmark, version, gseq, nextSeq, nowIso(), sessionId);
  });
  // 先读后写, 必须 IMMEDIATE 先拿写锁, 否则并发写会抛 SQLITE_BUSY_SNAPSHOT
  // Read-then-write: take the write lock up front or a concurrent writer trips SQLITE_BUSY_SNAPSHOT
  tx.immediate();
}

function pushSinkRow(sink: CommitSink, gseq: number, entry: any, entryUuid?: string): void {
  let arr = sink.rowsByGroup.get(gseq);
  if (!arr) { arr = []; sink.rowsByGroup.set(gseq, arr); }
  arr.push(entryUuid && !entry?.uuid ? { ...entry, uuid: entryUuid } : entry);
}

function flushSink(sessionId: string, sink: CommitSink): void {
  for (const group of sink.newRounds) {
    emit(sessionId, { type: 'group_created', payload: { group } });
  }
  const st = S();
  for (const [gseq, entries] of sink.rowsByGroup) {
    const row = st.getRound.get(sessionId, gseq) as any;
    const version = row ? row.entry_count : entries.length;
    emit(sessionId, {
      type: 'entries',
      payload: { group_id: String(gseq), group_id_version: version, entries },
    });
  }
}

// ── 书签式增量读取: 只产完整行, 书签只前进到行尾 ─────────────────────────

/*
 * Stream complete lines incrementally from a file starting at startByte, concatenating multi-chunk
 * lines once at the newline boundary to stay O(N) even on multi-MB JSONL records.
 */
function* iterateNewLines(filePath: string, startByte: number): Generator<{ text: string; endByte: number }> {
  let fd: number | null = null;
  try {
    try {
      fd = fs.openSync(filePath, 'r');
    } catch (e) {
      // 新会话: claude-code 首条 init 尚未落盘 → 原生 jsonl 还不存在. 这是正常时序
      // (SSE 打开常早于 agent 写首行), 不是错误: 静默跳过, 等下一次 sync 文件出现后再读.
      // 若不加守卫, fs.openSync 抛的 ENOENT 会一路冒到 /events /groups 报给前端.
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw e;
    }
    const size = fs.fstatSync(fd).size;
    if (startByte >= size) return;
    let pos = Math.max(0, startByte);
    let carryChunks: Buffer[] = [];
    const CHUNK = 256 * 1024;
    while (pos < size) {
      const want = Math.min(CHUNK, size - pos);
      const buf = Buffer.alloc(want);
      const n = fs.readSync(fd, buf, 0, want, pos);
      if (n <= 0) break;
      const sub = n === want ? buf : buf.subarray(0, n);
      let from = 0;
      let nl = sub.indexOf(10, from);
      // 跨块大行先暂存 chunk 数组, 见换行再一次性 concat, 避免 8MB 行反复复制退化成 O(N^2)
      // Buffer multi-chunk lines in an array and concat once at '\n' so 8MB lines stay O(N)
      if (nl < 0) {
        carryChunks.push(sub);
        pos += n;
        continue;
      }
      while (nl >= 0) {
        let lineBuf: Buffer;
        if (carryChunks.length > 0) {
          if (nl > from) carryChunks.push(sub.subarray(from, nl));
          lineBuf = Buffer.concat(carryChunks);
          carryChunks = [];
        } else {
          lineBuf = sub.subarray(from, nl);
        }
        yield { text: lineBuf.toString('utf8'), endByte: pos + nl + 1 };
        from = nl + 1;
        nl = sub.indexOf(10, from);
      }
      if (from < sub.length) {
        carryChunks = [sub.subarray(from)];
      }
      pos += n;
    }
  } finally {
    if (fd != null) { try { fs.closeSync(fd); } catch {} }
  }
}

// ── 迁移源 (冻结的旧 .mobius.jsonl): 见 mobius-agent-history-legacy.ts ────

// ── pending_round_openers: 出队开轮 ─────────────────────────────────────
// 阶段A (writeMobiusCoreEntry): 条目入库 (group_seq=NULL, round_opener=1) + uuid 入队,
// 只挂起不开轮. 出队 (flush) 触发点:
//   1. group 0 特殊: 新会话还没开过任何轮 (last_group_seq==0) → 阶段A 后立即出队,
//      等价旧「opener 提前」, spawn 前导落进第 1 轮而非第 0 轮.
//   2. dequeue 事件: scanPrimary 扫到 containDequeueEvent(entry)==true 时出队
//      (仅已开过轮的会话走到这; dequeue 必然全部出队, 故「全部 pending → 一个组」).
//   3. session 终止兜底: 后端 terminateSession 调 flushPendingOpeners 清空
//      (防 agent 崩溃后 dequeue 永不出现, pending 永久挂起).
// 多个 pending 一次性出队只开一组 (group_seq 只 +1); 组元数据取「最后一个」pending.

/*
 * Turns every parked round opener of a session into a single new group and reports it through the
 * sink. Rows were written earlier with group_seq = NULL and round_opener = 1; this assigns them
 * the new group_seq and adopts the LAST opener as the group's summary/opener timestamp.
 * Returns the new group_seq, or null when there was nothing to flush.
 */
function flushPendingOpenersToSink(sessionId: string, sink: CommitSink): number | null {
  const st = S();
  const state = st.getState.get(sessionId) as any;
  if (!state) return null;
  const pending: string[] = JSON.parse(state.pending_round_openers || '[]');
  // 没有挂起的开轮卡就没有可开的轮，直接返回
  // No parked opener means no round to open, so nothing to flush
  if (!pending.length) return null;

  const db = openStore();
  const resolved: { uuid: string; json: string; ts: number | null }[] = [];
  for (const uuid of pending) {
    const row = db.prepare('SELECT json, ts FROM entries WHERE session_id = ? AND uuid = ?').get(sessionId, uuid) as any;
    if (row) resolved.push({ uuid, json: row.json, ts: row.ts });
  }
  // 队列里的条目都没了（会话被重建等）→ 只清空队列, 不开组
  // Every queued entry is gone (session rebuilt) → clear the queue without opening a group
  if (!resolved.length) {
    db.prepare("UPDATE ingest_state SET pending_round_openers = '[]' WHERE session_id = ?").run(sessionId);
    return null;
  }

  // 组元数据取「最后一个」pending：它是这一轮真正在问的问题
  // The group takes the LAST pending as its opener: that is what the round actually asked
  const last = resolved[resolved.length - 1];
  const lastEntry = safeParseJson(last.json);
  const summary = summarizeUserText(lastEntry?.message?.content);

  // ✨ 核心：一个事务里开新组、把所有 pending 条目挂到该组、并清空队列
  // ✨ Core: one transaction opens the group, files every pending row into it and empties the queue
  const tx = db.transaction((): number => {
    const cur = st.getState.get(sessionId) as any;
    const gseq = (cur.last_group_seq || 0) + 1;
    st.insertRound.run(sessionId, gseq, last.uuid, last.ts, summary, resolved.length, nowIso());
    // 多条 pending 一次性出队只开一组，seq_in_group 按队列顺序落位
    // Several pending rows flushed at once become ONE group, seq_in_group follows queue order
    resolved.forEach((r, i) => st.updateEntryGroup.run(gseq, i, sessionId, r.uuid));
    db.prepare('UPDATE ingest_state SET last_group_seq = ?, pending_round_openers = ?, session_version = ? WHERE session_id = ?')
      .run(gseq, '[]', (cur.session_version || 0) + 1, sessionId);
    return gseq;
  });
  const gseq = tx.immediate() as number;

  sink.newRounds.push({
    id: String(gseq), seq: gseq,
    opener_ts: last.ts != null ? new Date(last.ts).toISOString() : null,
    user_summary: summary, version: resolved.length, entry_count: resolved.length,
  });
  sink.rowsByGroup.set(gseq, resolved.map((r) => {
    const entry = safeParseJson(r.json);
    return entry && !entry.uuid ? { ...entry, uuid: r.uuid } : entry;
  }).filter(Boolean));
  return gseq;
}

// 对外兜底入口 (terminateSession 等): 自建 sink 并立即广播.
function flushPendingOpeners(sessionId: string): number | null {
  const sink: CommitSink = { newRounds: [], rowsByGroup: new Map() };
  const gseq = flushPendingOpenersToSink(sessionId, sink);
  flushSink(sessionId, sink);
  return gseq;
}

// pending opener 的对外投影 (前端伪组 / pending_opener 事件共用同一形状).
function pendingMetaOf(entry: any): { id: string; opener_ts: string | null; user_summary: string } {
  return {
    id: entry?.uuid || '',
    opener_ts: entry?.timestamp || null,
    user_summary: summarizeUserText(entry?.message?.content),
  };
}

function hasPendingOpeners(sessionId: string): boolean {
  const st = S();
  const state = st.getState.get(sessionId) as any;
  if (!state) return false;
  const pending: string[] = JSON.parse(state.pending_round_openers || '[]');
  return pending.length > 0;
}

// ── 对外: 直写入口 (发送链路 / 错误扫描) ──────────────────────────────────

/**
 * 发送链路写入 user_input/compact 卡 = 唯一的开轮动作 (排除两个系统提醒串).
 * 适配器 harnessWriteMobiusCoreEntry 的公共实现.
 */
function writeMobiusCoreEntry(args: {
  sessionId: string;
  agentSessionId?: any;
  cwd?: any;
  backendName?: any;
  primaryPath?: string | null;
  containDequeueEvent?: (entry: any, pendingInputs?: string[]) => boolean;
  pendingInputs?: string[];
} & MobiusPromptRecord & CoreEntryRetryFields): boolean {
  // 固定 uuid: 重试时靠 INSERT OR IGNORE 幂等, 不会写出重复提问卡
  // Stable uuid makes retries idempotent (INSERT OR IGNORE never duplicates a card)
  const entryUuid = args.entryUuid || crypto.randomUUID();
  try {
    return writeMobiusCoreEntryOnce({ ...args, entryUuid });
  } catch (e) {
    const attempt = args.retryAttempt || 0;
    // 只对锁竞争重试: 其它错误 (字段/文件) 重试也不会好
    // Retry lock contention only; other failures would just repeat
    if (!isRetryableDbBusy(e) || attempt >= CORE_ENTRY_RETRY_DELAYS.length) throw e;
    const delay = CORE_ENTRY_RETRY_DELAYS[attempt];
    console.warn(`[agent-history] core entry busy (${args.sessionId}): [${(e as any)?.code}] retry ${attempt + 1}/${CORE_ENTRY_RETRY_DELAYS.length} in ${delay}ms`);
    setTimeout(() => {
      try {
        writeMobiusCoreEntry({ ...args, entryUuid, retryAttempt: attempt + 1 });
      } catch (err) {
        console.warn(`[agent-history] core entry retry failed (${args.sessionId}): [${(err as any)?.code || 'unknown'}] ${(err as Error)?.message || err}`);
      }
    }, delay).unref?.();
    // 首次失败照常抛给调用方 (适配器告警并返回 false), 重试在后台补写
    // Rethrow so the adapter still warns; the background retry does the repair
    throw e;
  }
}

// 锁竞争重试退避 (ms): 三次足够覆盖十几秒的极端持锁, 再多会长期占着定时器
// Backoff for lock contention: three tries cover even a very long hold
const CORE_ENTRY_RETRY_DELAYS = [200, 800, 2000];

// 重试内部字段: uuid 跨重试不变 (幂等), retryAttempt 数已重试次数
// Retry bookkeeping: a stable uuid across attempts, plus how many tries already happened
interface CoreEntryRetryFields {
  entryUuid?: string;
  retryAttempt?: number;
}

function isRetryableDbBusy(e: any): boolean {
  const code = String(e?.code || '');
  return code === 'SQLITE_BUSY' || code === 'SQLITE_BUSY_SNAPSHOT' || code === 'SQLITE_LOCKED';
}

function writeMobiusCoreEntryOnce(args: {
  sessionId: string;
  agentSessionId?: any;
  cwd?: any;
  backendName?: any;
  primaryPath?: string | null;
  containDequeueEvent?: (entry: any, pendingInputs?: string[]) => boolean;
  pendingInputs?: string[];
} & MobiusPromptRecord & CoreEntryRetryFields): boolean {
  const sessionId = args.sessionId;
  if (!sessionId) return false;
  const entry = buildMobiusUserEntry(args);
  const json = JSON.stringify(entry);
  const ts = parseTimestampMs(entry);
  const db = openStore();
  const st = S();

  // 确保有状态行 (新会话首条消息可能先于任何 sync).
  if (!st.getState.get(sessionId)) {
    // 首触即直写且路径已知: 先完整同步一次 (含旧文件迁移 backfill), 让历史轮次先开组、
    // 本轮 opener 排在最后 — 组序 = 时间序. (路径未知 = 新会话无迁移源, 直接建行,
    // 迁移标记保持 0, 由首次 sync 检查.)
    if (args.primaryPath) {
      try { syncSession(sessionId, args.primaryPath, args.containDequeueEvent, args.pendingInputs); } catch {}
    }
    if (!st.getState.get(sessionId)) {
      st.insertState.run(sessionId, args.primaryPath || '');
    }
  }

  // 开轮只由 kind 决定: 会话页用户提问与小莫提问开新组, 其余一律归当前组
  // Only the kind decides: a session/assistant prompt opens a round, everything else joins the current one
  const opensRound = kindOpensRound(entry?.mobius?.kind);
  const sink: CommitSink = { newRounds: [], rowsByGroup: new Map() };

  if (!opensRound) {
    // 不开轮的消息 (监控/黑板/系统提醒): 写入但归当前组.
    const tx = db.transaction(() => {
      const state = st.getState.get(sessionId) as any;
      const gseq = state.last_group_seq || 0;
      const count = ensureGroupRow(sessionId, gseq);
      const res = st.insertEntry.run(sessionId, entry.uuid, state.next_seq || 1, gseq, count, 0, 'direct', ts, json);
      st.updateRoundCount.run(count + (res.changes === 1 ? 1 : 0), sessionId, gseq);
      if (res.changes === 1) {
        db.prepare('UPDATE ingest_state SET next_seq = ?, session_version = ?, last_synced_at = ? WHERE session_id = ?')
          .run((state.next_seq || 1) + 1, (state.session_version || 0) + 1, nowIso(), sessionId);
        pushSinkRow(sink, gseq, entry);
      }
    });
    tx.immediate();
    flushSink(sessionId, sink);
    return true;
  }

  // 阶段A: 入库 + 入队.
  const txA = db.transaction(() => {
    const state = st.getState.get(sessionId) as any;
    st.insertEntry.run(sessionId, entry.uuid, state.next_seq || 1, null, null, 1, 'direct', ts, json);
    const pending: string[] = JSON.parse(state.pending_round_openers || '[]');
    // 重试可能重复入队同一个 uuid: 去重, 否则出队时条数/组元数据会算错
    // A retry may enqueue the same uuid twice; dedupe or the flush miscounts the group
    if (!pending.includes(entry.uuid)) pending.push(entry.uuid);
    db.prepare('UPDATE ingest_state SET next_seq = ?, pending_round_openers = ?, session_version = ?, last_synced_at = ? WHERE session_id = ?')
      .run((state.next_seq || 1) + 1, JSON.stringify(pending), (state.session_version || 0) + 1, nowIso(), sessionId);
  });
  txA.immediate();

  // 出队决策: group 0 特殊 (新会话还没开过轮) → 立即出队 (等价旧 opener 提前);
  // 已开过轮 → 挂起等 scanPrimary 扫到 dequeue 事件再出队, 前端先收到 pending_opener.
  const stateAfterA = st.getState.get(sessionId) as any;
  if ((stateAfterA.last_group_seq || 0) === 0) {
    flushPendingOpenersToSink(sessionId, sink);
  } else {
    emit(sessionId, { type: 'pending_opener', payload: { entry: pendingMetaOf(entry) } });
  }
  flushSink(sessionId, sink);
  return true;
}

/**
 * 错误扫描写入 recent_error 卡: 归当前组, 不开轮.
 * 去重沿旧规则 — 本会话最后一条 entry 已是 error 时不重复落.
 */
function writeMobiusErrorEntry(args: {
  sessionId: string;
  agentSessionId?: any;
  cwd?: any;
  backendName?: any;
  primaryPath?: string | null;
  containDequeueEvent?: (entry: any, pendingInputs?: string[]) => boolean;
  pendingInputs?: string[];
  error?: any;
}): boolean {
  const sessionId = args.sessionId;
  if (!sessionId) return false;
  if (args.primaryPath) {
    try { syncSession(sessionId, args.primaryPath, args.containDequeueEvent, args.pendingInputs); } catch {}
  }
  const st = S();
  if (!st.getState.get(sessionId)) {
    if (!args.primaryPath) return false;
    st.insertState.run(sessionId, args.primaryPath);
  }
  // TUI captures remain unchanged across status polls. Checking only the last
  // entry is insufficient: any normal event appended after an error makes the
  // same stale screen error look new on the next poll. Deduplicate by the
  // stable error payload across a bounded recent window instead.
  const message = String(args.error?.message || '').slice(0, 4000);
  const contextFingerprint = args.error?.contextFingerprint
    ? String(args.error.contextFingerprint)
    : null;
  const recentRows = openStore().prepare(
    'SELECT json FROM entries WHERE session_id = ? ORDER BY seq DESC LIMIT 100'
  ).all(sessionId) as any[];
  for (const row of recentRows) {
    const previous = safeParseJson(row?.json);
    if (previous?.type !== 'error') continue;
    const previousMessage = String(previous?.message?.content || '').slice(0, 4000);
    const previousContextFingerprint = previous?.mobius?.context_fingerprint
      ? String(previous.mobius.context_fingerprint)
      : null;
    if (
      previousMessage === message
      && previousContextFingerprint === contextFingerprint
    ) return false;
  }
  const entry = buildMobiusErrorEntry(args);
  const json = JSON.stringify(entry);
  const ts = parseTimestampMs(entry);
  const db = openStore();
  const sink: CommitSink = { newRounds: [], rowsByGroup: new Map() };
  const tx = db.transaction(() => {
    const state = st.getState.get(sessionId) as any;
    const gseq = state.last_group_seq || 0;
    const count = ensureGroupRow(sessionId, gseq);
    const res = st.insertEntry.run(sessionId, entry.uuid, state.next_seq || 1, gseq, count, 0, 'direct', ts, json);
    st.updateRoundCount.run(count + (res.changes === 1 ? 1 : 0), sessionId, gseq);
    if (res.changes === 1) {
      db.prepare('UPDATE ingest_state SET next_seq = ?, session_version = ?, last_synced_at = ? WHERE session_id = ?')
        .run((state.next_seq || 1) + 1, (state.session_version || 0) + 1, nowIso(), sessionId);
      pushSinkRow(sink, gseq, entry);
    }
  });
  tx.immediate();
  flushSink(sessionId, sink);
  return true;
}

// ── 对外: syncSession (其余一切更新的唯一来源) ────────────────────────────

export interface SyncResult {
  ok: boolean;
  error?: string;
  inserted?: number;
}

function markError(sessionId: string, message: string): SyncResult {
  openStore().prepare('UPDATE ingest_state SET error = ? WHERE session_id = ?').run(message, sessionId);
  return { ok: false, error: message };
}

// [legacy-migration] 第四个参数: 迁移源 (无则纯原生轨扫描); 第五个: 本次调用是否结算迁移标记.
// 第六个: 出队事件检测 (缺省恒 true = 立即出队). 删除迁移时一并删掉 legacy 相关参数.
// 第七个: 每批落库条数, 缺省 5000. 后台索引可传小值, 让写事务更短 (前台默认不变).
// Seventh: rows per commit batch, 5000 by default; a background indexer may pass a small
// value to keep write transactions short without slowing the foreground path.
function scanPrimary(sessionId: string, filePath: string, mode: 'initial' | 'members', legacy: LegacyBackfill | null, markLegacyDone: boolean, containDequeueEvent?: (entry: any, pendingInputs?: string[]) => boolean, pendingInputs: string[] = [], chunkEntries: number = SCAN_CHUNK_ENTRIES): SyncResult {
  const db = openStore();
  const st = S();
  const state = st.getState.get(sessionId) as any;
  const bookmark = mode === 'members' ? (state.primary_read_bytes || 0) : 0;
  const size = fs.existsSync(filePath) ? fs.statSync(filePath).size : 0;
  // 原生文件被截断/轮转 (大小 < 已读书签) → 不报错, 直接把书签重置为 0 从头读
  //   原因: 之前用 markError 会让前端展示红色错误条, 但文件其实可以继续从开头增量同步.
  //   若新文件 < 旧书签, 仅丢弃截断后丢失的那部分历史; 仍能保留对当前活跃会话的实时观察.
  if (size < bookmark) {
    // 重置书签: 让本次从 0 开始, 同时把持久化书签也清零, 避免下次再撞到同样的不变量.
    openStore().prepare('UPDATE ingest_state SET primary_read_bytes = 0, error = NULL WHERE session_id = ?').run(sessionId);
    return scanPrimary(sessionId, filePath, mode, legacy, markLegacyDone, containDequeueEvent, pendingInputs, chunkEntries);
  }

  const sink: CommitSink = { newRounds: [], rowsByGroup: new Map() };
  let pendingRows: PendingRow[] = [];
  let batchEnd = bookmark;
  let insertedTotal = 0;
  // 定序锚: 原生行里 933+ 行无时间戳 (claude-code 元数据行), 用最近一次有效 ts 给它们定序 —
  // 元数据行写在哪个时刻之后, 就参与哪个时刻的归并.
  let lastKnownTs: number | null = null;
  // 出队检测缺省恒 true (codex / deepseek 占位), 但基类已提供同名方法, 调用方照传.
  const detectDequeue = containDequeueEvent || (() => true);

  const commit = () => {
    if (pendingRows.length === 0) return;
    commitBatch(sessionId, pendingRows, batchEnd, sink);
    insertedTotal += pendingRows.length;
    pendingRows = [];
  };

  for (const line of iterateNewLines(filePath, bookmark)) {
    const entry = safeParseJson(line.text);
    if (entry) {
      const lineTs = parseTimestampMs(entry);
      const anchorTs = lineTs != null ? lineTs : lastKnownTs;
      if (lineTs != null) lastKnownTs = lineTs;
      // [legacy-migration] 归并序: 迁移条目按时间戳插到原生行之前 (同刻原生优先; 无锚不 flush).
      if (legacy) pendingRows.push(...legacy.takeUpTo(anchorTs));
      // 出队触发: 本行是出队事件 且 有挂起的 opener → 先结清前导行到旧组, 再一次性开组.
      if (detectDequeue(entry, pendingInputs) && hasPendingOpeners(sessionId)) {
        commit();
        flushPendingOpenersToSink(sessionId, sink);
      }
      pendingRows.push({ entry, json: line.text, origin: 'primary', roundOpener: false, ts: parseTimestampMs(entry) });
      // task 快照: 紧跟锚点条目之后落库.
      try {
        const snapshot = taskAccumulator.absorbPrimaryEntry(filePath, line.text);
        if (snapshot) {
          // [legacy-migration] 旧文件已有同锚点快照 → 跳过 (防双份).
          const anchor = snapshot?.mobius?.anchor_uuid;
          if (typeof anchor !== 'string' || !legacy?.hasSnapshotAnchor(anchor)) {
            pendingRows.push({ entry: snapshot, json: JSON.stringify(snapshot), origin: 'direct', roundOpener: false, ts: parseTimestampMs(snapshot) });
          }
        }
      } catch (e) {
        console.warn(`[agent-history] task absorb failed: ${(e as Error)?.message || e}`);
      }
    }
    batchEnd = line.endByte;
    if (pendingRows.length >= Math.max(1, chunkEntries)) commit();
  }
  // [legacy-migration] 扫描结束: 取出剩余迁移条目.
  if (legacy) pendingRows.push(...legacy.takeAll());
  commit();

  // [legacy-migration] 本次检查过迁移源: 有源 → 记已消费字节; 无源 → -1 (查过没有).
  // 0 恒表示 "从未检查", 兼容旧数据 (旧代码无源时也写 0, 下次 sync 重查一次后落 -1).
  if (markLegacyDone) {
    db.prepare('UPDATE ingest_state SET legacy_read_bytes = ? WHERE session_id = ?')
      .run(legacy ? legacy.consumedBytes() : -1, sessionId);
  }

  flushSink(sessionId, sink);
  return { ok: true, inserted: insertedTotal };
}

/**
 * 读前补齐: 从书签读原生 jsonl 到 EOF, 分块事务落库.
 * 首次 (无状态行) = backfill: 冻结的旧 .mobius.jsonl 与原生轨按时间戳归并,
 * 见开轮卡切组 (origin='legacy'). 之后旧文件永不再读.
 */
function syncSession(sessionId: string, primaryPath: string | null | undefined, containDequeueEvent?: (entry: any, pendingInputs?: string[]) => boolean, pendingInputs: string[] = [], chunkEntries?: number): SyncResult {
  const st = S();
  let state = st.getState.get(sessionId) as any;
  let created = false;
  if (!state) {
    if (!primaryPath) return { ok: true, inserted: 0 };
    st.insertState.run(sessionId, primaryPath);
    state = st.getState.get(sessionId) as any;
    created = true;
  }
  // 旧版截断检测留下的粘性错误 (markError 现已无调用点): 文件确实比书签短时放行到 scanPrimary 的
  // 书签重置分支 (那里会清掉 error), 其余错误维持直接返回.
  // A sticky error left by the old truncation detector (markError has no callers now): when the file
  // really is shorter than the bookmark, fall through to scanPrimary's bookmark reset, which clears it;
  // any other error still returns at once.
  if (state.error) {
    const size = primaryPath && fs.existsSync(primaryPath) ? fs.statSync(primaryPath).size : null;
    if (size == null || size >= (state.primary_read_bytes || 0)) return { ok: false, error: state.error };
  }
  if (!primaryPath) return { ok: true, inserted: 0 };

  // 换轨 (respawn 换了原生会话): 先把旧轨读到尾, 再从 0 读新轨.
  if (state.primary_path && state.primary_path !== primaryPath) {
    const oldPath = state.primary_path;
    if (fs.existsSync(oldPath)) {
      const r = scanPrimary(sessionId, oldPath, 'members', null, false, containDequeueEvent, pendingInputs, chunkEntries);
      if (!r.ok) return r;
      openStore().prepare('UPDATE ingest_state SET primary_path = ?, primary_read_bytes = 0 WHERE session_id = ?')
        .run(primaryPath, sessionId);
    } else {
      openStore().prepare('UPDATE ingest_state SET primary_path = ? WHERE session_id = ?').run(primaryPath, sessionId);
    }
  } else if (state.primary_path !== primaryPath) {
    // 状态行是空路径占位 (直写先于任何 sync 创建) → 认领当前路径.
    openStore().prepare('UPDATE ingest_state SET primary_path = ? WHERE session_id = ?').run(primaryPath, sessionId);
  }

  // [legacy-migration] backfill 触发条件 = legacy_read_bytes == 0 (从未检查), 不再看 created:
  // opener 提前写入也会建状态行, 若按 created 判定, 这些会话的旧文件会被永久跳过.
  const needLegacy = Number(state.legacy_read_bytes) === 0;
  const legacy = needLegacy ? loadLegacyBackfill(primaryPath) : null;
  return scanPrimary(sessionId, primaryPath, created ? 'initial' : 'members', legacy, needLegacy, containDequeueEvent, pendingInputs, chunkEntries);
}

// ── 对外: 查询 (① ② + 旧 getHistory 兼容) ───────────────────────────────

interface GroupMeta {
  id: string;
  seq: number;
  opener_ts: string | null;
  user_summary: string;
  version: number;
  entry_count: number;
  essential_dict?: { opener: any | null; final: any | null };
}

function isEssentialFinalEntry(entry: any): boolean {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.type === 'assistant' && entry.message?.stop_reason === 'end_turn') return true;
  if (entry.type === 'assistant') {
    const content = entry.message?.content;
    return typeof content === 'string' && content.trim().length > 0
      || Array.isArray(content) && content.some((block: any) =>
        (block?.type === 'text' || block?.type === 'output_text') && typeof block?.text === 'string' && block.text.trim().length > 0,
      );
  }
  if (entry.type === 'response_item' && entry.payload?.type === 'message' && entry.payload?.role === 'assistant') {
    const content = entry.payload?.content;
    return typeof content === 'string' && content.trim().length > 0
      || Array.isArray(content) && content.some((block: any) =>
        (block?.type === 'text' || block?.type === 'output_text') && typeof block?.text === 'string' && block.text.trim().length > 0,
      );
  }
  return false;
}

const ESSENTIAL_DICT_CACHE_MAX = 4000;
const essentialDictCache = new Map<string, { opener: any | null; final: any | null }>();

/*
 * Drop cached essential projections for one session when its data is deleted.
 */
function clearEssentialDictCacheForSession(sessionId: string): void {
  const prefix = `${sessionId}:`;
  for (const key of essentialDictCache.keys()) {
    if (key.startsWith(prefix)) essentialDictCache.delete(key);
  }
}

/*
 * Resolve only the opener and final assistant entry for one round without materialising the whole
 * group in memory. Uses point lookup for opener, reverse cursor iteration for final, and an LRU
 * cache keyed by (sessionId, group_seq, entry_count) because historical rounds are immutable.
 */
function essentialDictForRound(sessionId: string, round: any): { opener: any | null; final: any | null } {
  const cacheKey = `${sessionId}:${round.group_seq}:${round.entry_count || 0}`;
  const cached = essentialDictCache.get(cacheKey);
  if (cached) {
    essentialDictCache.delete(cacheKey);
    essentialDictCache.set(cacheKey, cached);
    return cached;
  }

  const st = S();
  let opener: any | null = null;
  let openerUuid = '';
  // ✨ 核心: opener 走主键/首条定位, 不加载整组条目 (单组可能含数百 MB 截图)
  // ✨ Core: fetch opener via point lookup instead of loading the entire group (which may be hundreds of MB)
  if (round.round_opener_uuid) {
    const openerRow = st.getEntry.get(sessionId, round.round_opener_uuid) as { json?: string } | undefined;
    opener = openerRow?.json ? safeParseJson(openerRow.json) : null;
    openerUuid = opener ? String(round.round_opener_uuid) : '';
  }
  if (!opener) {
    const openerRow = st.getGroupOpener.get(sessionId, round.group_seq) as { uuid?: string; json?: string } | undefined;
    opener = openerRow?.json ? safeParseJson(openerRow.json) : null;
    openerUuid = opener && openerRow?.uuid ? String(openerRow.uuid) : '';
  }

  let final: any | null = null;
  let finalUuid = '';
  // ✨ 核心: 逆序游标逐行找最后一条 assistant 文本, 命中即停, 峰值内存 O(1 行)
  // ✨ Core: stream rows in reverse via cursor and stop on the first assistant text entry (O(1 row) memory)
  for (const row of st.listGroupEntriesDesc.iterate(sessionId, round.group_seq) as IterableIterator<{ uuid: string; json: string }>) {
    if (!row?.json || !row.json.includes('assistant')) continue;
    const entry = safeParseJson(row.json);
    if (isEssentialFinalEntry(entry)) {
      final = entry;
      finalUuid = row.uuid;
      break;
    }
  }

  const result = {
    opener: projectHistoryEntryImages(sessionId, opener, openerUuid),
    final: projectHistoryEntryImages(sessionId, final, finalUuid),
  };
  if (essentialDictCache.size >= ESSENTIAL_DICT_CACHE_MAX) {
    const oldestKey = essentialDictCache.keys().next().value;
    if (oldestKey !== undefined) essentialDictCache.delete(oldestKey);
  }
  essentialDictCache.set(cacheKey, result);
  return result;
}

function getGroups(sessionId: string, withEssential = false): { session_version: number; groups: GroupMeta[] } {
  const st = S();
  const state = st.getState.get(sessionId) as any;
  const rounds = st.listRounds.all(sessionId) as any[];
  return {
    session_version: state ? (state.session_version || 0) : 0,
    groups: rounds.map((r) => {
      const group: GroupMeta = {
        id: String(r.group_seq),
        seq: r.group_seq,
        opener_ts: r.round_opener_ts != null ? new Date(r.round_opener_ts).toISOString() : null,
        user_summary: r.user_summary || '',
        version: r.entry_count || 0,
        entry_count: r.entry_count || 0,
      };
      if (withEssential) group.essential_dict = essentialDictForRound(sessionId, r);
      return group;
    }),
  };
}

/*
 * Return one group's entry list for protocol ②, streaming via cursor so raw base64 payloads are
 * projected and released row-by-row rather than stacked in V8 heap all at once.
 */
function getGroupEntries(sessionId: string, groupSeq: number): { group_id: string; version: number; entries: any[] } | null {
  const st = S();
  const round = st.getRound.get(sessionId, groupSeq) as any;
  // 组行不存在 = 该组已被删除或从未存在，调用方按 404 处理
  // A missing group row means the group was deleted or never existed, the caller answers 404
  if (!round) return null;
  const entries: any[] = [];
  // 游标逐行投影图片, 避免整组几百 MB 原始 JSON 与投影结果同时驻留堆内存
  // Stream rows through a cursor so raw multi-MB base64 strings can be GC'd right after projection
  for (const r of st.listGroupEntries.iterate(sessionId, groupSeq) as IterableIterator<{ uuid: string; json: string }>) {
    const parsed = safeParseJson(r.json);
    if (parsed) entries.push(projectHistoryEntryImages(sessionId, parsed, r.uuid));
  }
  return {
    group_id: String(groupSeq),
    version: round.entry_count || entries.length,
    entries,
  };
}

function getEntryImage(sessionId: string, entryUuid: string, imageIndex: number): { mime: string; base64: string } | null {
  const row = S().getEntry.get(sessionId, entryUuid) as { json?: string } | undefined;
  if (!row?.json) return null;
  return historyEntryImageAt(safeParseJson(row.json), imageIndex);
}

/*
 * Stream all stored raw JSON rows of a session in arrival order (seq ASC) via a SQLite cursor so
 * read-only consumers (waterfall, assistant snapshot) stay O(1 row) in heap even on multi-GB sessions.
 */
function iterateStoredEntries(
  sessionId: string,
  primaryPath: string | null | undefined,
  onRow: (row: { seq: number; json: string }, index: number) => void,
  opts: {
    containDequeueEvent?: (entry: any, pendingInputs?: string[]) => boolean;
    pendingInputs?: string[];
  } = {},
): { total: number; sentinel: number } {
  if (primaryPath) {
    try { syncSession(sessionId, primaryPath, opts.containDequeueEvent, opts.pendingInputs || []); } catch {}
  }
  const st = S();
  let total = 0;
  // 逐行流式读取, 绝不 .all() 拉空堆内存; 回调内不得对本库发起写事务
  // Stream one row at a time instead of .all(); callbacks must remain read-only on this DB
  for (const row of st.listSessionEntriesAsc.iterate(sessionId) as IterableIterator<{ seq: number; json: string }>) {
    onRow(row, total);
    total += 1;
  }
  const state = st.getState.get(sessionId) as any;
  return {
    total,
    sentinel: state ? (state.primary_read_bytes || 0) : 0,
  };
}

/*
 * Scan a session's stored entries in reverse (seq DESC) via a SQLite cursor and return the first
 * non-null match. An optional rawFilter skips JSON.parse on non-matching rows.
 */
function findLatestStoredEntry<T>(
  sessionId: string,
  primaryPath: string | null | undefined,
  matcher: (entry: any) => T | null | undefined,
  opts: {
    containDequeueEvent?: (entry: any, pendingInputs?: string[]) => boolean;
    pendingInputs?: string[];
    rawFilter?: (rawJson: string) => boolean;
  } = {},
): { found: boolean; value: T | null; hadRows: boolean } {
  if (primaryPath) {
    try { syncSession(sessionId, primaryPath, opts.containDequeueEvent, opts.pendingInputs || []); } catch {}
  }
  const st = S();
  let hadRows = false;
  for (const row of st.listSessionEntriesDesc.iterate(sessionId) as IterableIterator<{ seq: number; json: string }>) {
    hadRows = true;
    if (opts.rawFilter && !opts.rawFilter(row.json)) continue;
    const entry = safeParseJson(row.json);
    if (!entry) continue;
    const matched = matcher(entry);
    if (matched != null) return { found: true, value: matched, hadRows };
  }
  return { found: false, value: null, hadRows };
}

/** 旧 getHistory 语义的库版: 全部条目按到达序. 仅供兼容/脚本使用; 大会话请改用 iterateStoredEntries. */
function getHistorySnapshot(sessionId: string, primaryPath: string | null | undefined, containDequeueEvent?: (entry: any, pendingInputs?: string[]) => boolean, pendingInputs: string[] = []): {
  entries: any[]; total: number; truncated: boolean; sentinel: any;
} {
  if (primaryPath) {
    try { syncSession(sessionId, primaryPath, containDequeueEvent, pendingInputs); } catch {}
  }
  const st = S();
  const entries: any[] = [];
  let total = 0;
  // 游标逐行解析, 避免原始 JSON 字符串数组与解析对象同时占满堆内存
  // Parse through a cursor so raw JSON strings are not retained alongside parsed objects
  for (const r of st.listSessionEntriesAsc.iterate(sessionId) as IterableIterator<{ seq: number; json: string }>) {
    total += 1;
    const parsed = safeParseJson(r.json);
    if (parsed) entries.push(parsed);
  }
  const state = st.getState.get(sessionId) as any;
  return {
    entries,
    total,
    truncated: false,
    sentinel: state ? (state.primary_read_bytes || 0) : 0,
  };
}

/*
 * Incremental-sync then stream one session's stored raw entries. This is the single
 * read path for full-record consumers (session-transfer digest building): sync first
 * brings the store up to date from the native jsonl (bookmark-based; a missing file
 * is a no-op, a never-ingested session gets a full initial scan), then rows are
 * delivered in seq order page by page — the connection is released between pages, so
 * callers may run other queries inside onEntry (unlike a raw .iterate() cursor).
 */
export function syncAndIterateStoredEntries(
  sessionId: string,
  primaryPath: string | null | undefined,
  onEntry: (entry: any, index: number) => void,
  opts: { maxRowChars?: number } = {},
): { syncOk: boolean; syncError: string | null; recordCount: number; skippedOversized: number; lastSyncedAt: string | null } {
  let syncOk = true;
  let syncError: string | null = null;
  try {
    const r = syncSession(sessionId, primaryPath || undefined);
    if (r && r.ok === false) {
      syncOk = false;
      syncError = r.error || 'sync failed';
    }
  } catch (e) {
    syncOk = false;
    syncError = (e as Error)?.message || String(e);
  }
  const maxRowChars = Number.isFinite(opts.maxRowChars) && (opts.maxRowChars as number) > 0
    ? (opts.maxRowChars as number)
    : 0;
  const db = openStore();
  // 每页 100 行且超长行在 SQL 层置 NULL, 防止全截图会话单页把数百 MB 搬进 V8
  // Page 100 rows at a time and null out oversized json inside SQLite so giant rows never enter V8
  const PAGE = 100;
  const pageStmt = db.prepare(
    'SELECT seq, LENGTH(json) AS len, CASE WHEN ? > 0 AND LENGTH(json) > ? THEN NULL ELSE json END AS json FROM entries WHERE session_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?',
  );
  let lastSeq = 0;
  let recordCount = 0;
  let skippedOversized = 0;
  for (;;) {
    const rows = pageStmt.all(maxRowChars, maxRowChars, sessionId, lastSeq, PAGE) as Array<{ seq: number; len: number; json: string | null }>;
    if (!rows.length) break;
    for (const row of rows) {
      lastSeq = row.seq;
      // 与旧文件直读同一守卫语义: 单行超长 (整图 base64) 跳过并计数, 不进解析管线
      // Same guard as the old file reader: skip+count oversized rows, never parse them
      if (maxRowChars && (row.json === null || row.len > maxRowChars)) { skippedOversized += 1; continue; }
      if (!row.json) continue;
      const entry = safeParseJson(row.json);
      if (!entry) continue;
      onEntry(entry, recordCount);
      recordCount += 1;
    }
  }
  const state = S().getState.get(sessionId) as any;
  return { syncOk, syncError, recordCount, skippedOversized, lastSyncedAt: state?.last_synced_at || null };
}

/** 挂起中的开轮卡 (pending_round_openers): 前端把它们当作「特殊的最后一个组」渲染. */
function getPendingOpeners(sessionId: string): { id: string; opener_ts: string | null; user_summary: string }[] {
  const st = S();
  const state = st.getState.get(sessionId) as any;
  if (!state) return [];
  const pending: string[] = JSON.parse(state.pending_round_openers || '[]');
  if (!pending.length) return [];
  const db = openStore();
  const out: { id: string; opener_ts: string | null; user_summary: string }[] = [];
  for (const uuid of pending) {
    const row = db.prepare('SELECT json FROM entries WHERE session_id = ? AND uuid = ?').get(sessionId, uuid) as any;
    if (!row) continue;
    const entry = safeParseJson(row.json);
    if (entry) out.push(pendingMetaOf(entry));
  }
  return out;
}

/** 会话删除: 三表级联. */
function deleteSessionData(sessionId: string): void {
  const st = S();
  const tx = openStore().transaction(() => {
    st.deleteEntries.run(sessionId);
    st.deleteRounds.run(sessionId);
    st.deleteState.run(sessionId);
  });
  try { tx.immediate(); } catch {}
  subscribers.delete(sessionId);
  clearEssentialDictCacheForSession(sessionId);
}

/*
 * 反查 jsonl 主路径对应的会话 id (仅在 ingest_state 登记过的路径才算数).
 * 供 tool-result-media 端点校验 <persisted-output> 落盘文件归属于用户可读的会话.
 */
export function sessionIdOfJsonlPath(primaryPath: string): string | null {
  const row = S().getSessionByPath.get(primaryPath) as { session_id?: string } | undefined;
  return row?.session_id ?? null;
}

export {
  syncSession,
  getGroups,
  getGroupEntries,
  getEntryImage,
  getPendingOpeners,
  getHistorySnapshot,
  iterateStoredEntries,
  findLatestStoredEntry,
  writeMobiusCoreEntry,
  writeMobiusErrorEntry,
  flushPendingOpeners,
  deleteSessionData,
  subscribeSessionEvents,
};
