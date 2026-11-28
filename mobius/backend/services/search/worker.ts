import Database from 'better-sqlite3';
import fs from 'fs';
import { historyStorePath, syncSession } from '../mobius-agent-history';
import { indexBatch, queryIndex, type BatchMetrics } from './index';
import { cpuRestMs, SEARCH_CPU_COUNT } from './cpu-budget';

const db = new Database(historyStorePath());
db.pragma('busy_timeout=0');
db.pragma('cache_size=-8192');
let inventory: Array<{ sessionId: string; path: string | null; backend: string }> = [];
let allowed = new Set<string>();
let cursor = 0;
let sweepNeeded = false;
const sizes = new Map<string, string>();

// ✨ 可用性扫描: 原始记录已不存在 (无路径 / 文件被删) 的会话登记到 history_search_unavailable,
//    查询端据此把它们从「尚未归集」里剔除; 文件回来或会话退出清单时删标记, 回到正常同步. 只写差量.
// ✨ Availability sweep: sessions whose transcript is gone (no path / file deleted) are recorded in
//    history_search_unavailable so queries stop counting them as a backlog; a returning file or a
//    session leaving the inventory clears its mark and normal syncing resumes. Only the diff is written.
function sweepAvailability(): void {
  const mark = db.prepare('INSERT OR REPLACE INTO history_search_unavailable VALUES(?,?,?)');
  const remove = db.prepare('DELETE FROM history_search_unavailable WHERE session_id=?');
  db.transaction(() => {
    const current = new Map((db.prepare('SELECT session_id,reason FROM history_search_unavailable').all() as any[])
      .map(row => [row.session_id, row.reason] as [string, string]));
    const next = new Map<string, string>();
    for (const source of inventory) {
      if (!source.path) { next.set(source.sessionId, 'no_path'); continue; }
      let present = true;
      try { present = fs.statSync(source.path).isFile(); }
      catch (error: any) {
        if (error.code !== 'ENOENT') { console.warn('[search] availability:', error.message); continue; }
        present = false;
      }
      if (!present) next.set(source.sessionId, 'missing');
    }
    const now = new Date().toISOString();
    for (const [sessionId, reason] of next) if (current.get(sessionId) !== reason) mark.run(sessionId, reason, now);
    for (const sessionId of current.keys()) if (!next.has(sessionId)) remove.run(sessionId);
  }).immediate();
}

function syncSource(): void {
  for (let count = 0; count < Math.min(20, inventory.length); count++) {
    const source = inventory[cursor++ % inventory.length];
    if (!source.path) continue;
    try {
      const stat = fs.statSync(source.path);
      const signature = `${source.path}|${stat.ino}|${stat.size}|${stat.mtimeMs}`;
      if (sizes.get(source.sessionId) === signature) continue;
      const state = db.prepare('SELECT pending_round_openers,primary_path,primary_read_bytes FROM ingest_state WHERE session_id=?').get(source.sessionId) as any;
      if (state && JSON.parse(state.pending_round_openers).length) continue;
      if (state?.primary_path === source.path && state.primary_read_bytes === stat.size) {
        sizes.set(source.sessionId, signature);
        continue;
      }
      const result = syncSession(source.sessionId, source.path, entry => {
        if (source.backend === 'tmux-codex') return entry?.type === 'response_item' && entry?.payload?.type === 'message' && entry?.payload?.role === 'user'
          || entry?.type === 'event_msg' && entry?.payload?.type === 'task_started';
        return false;
      }, [], 20);
      if (result.ok) sizes.set(source.sessionId, signature);
      break;
    } catch (error: any) {
      if (String(error.code).startsWith('SQLITE_BUSY')) return;
      if (error.code !== 'ENOENT') console.warn('[search] history sync:', error.message);
    }
  }
}

process.on('message', (message: any) => {
  if (message.type === 'inventory') {
    inventory = message.sources;
    allowed = new Set(inventory.map(source => source.sessionId));
    sweepNeeded = true;
  } else if (message.type === 'query') {
    try { process.send?.({ id: message.id, result: queryIndex(db, message.request) }); }
    catch (error: any) { process.send?.({ id: message.id, error: error.message }); }
  }
});

if (process.env.MOBIUS_SEARCH_WORKER === 'indexer') {
  let lastSync = 0;
  let lastReport = performance.now();
  let lastCpu = process.cpuUsage();
  let totals: BatchMetrics = { readMs: 0, tokenizeMs: 0, writeMs: 0, processed: 0, skipped: 0 };
  const run = () => {
    const cycleStarted = performance.now();
    const cycleCpu = process.cpuUsage();
    let more = false;
    try {
      if (inventory.length) {
        // 扫描成功才清标记: 争锁失败 (SQLITE_BUSY) 时下一轮重试, 不会丢掉这次清单的可用性更新.
        // Clear the flag only after a successful sweep: a lost lock race (SQLITE_BUSY) retries next cycle
        // instead of dropping this inventory's availability update.
        if (sweepNeeded) { sweepAvailability(); sweepNeeded = false; }
        if (Date.now() - lastSync >= 1000) { lastSync = Date.now(); syncSource(); }
        const metrics = {} as BatchMetrics;
        more = indexBatch(db, allowed, 10, metrics);
        for (const key of Object.keys(totals) as Array<keyof BatchMetrics>) totals[key] += metrics[key];
        const now = performance.now();
        if (now - lastReport >= 10000) {
          const cpu = process.cpuUsage(lastCpu);
          const cpuPercent = (cpu.user + cpu.system) / ((now - lastReport) * 10 * SEARCH_CPU_COUNT);
          db.prepare('INSERT OR REPLACE INTO history_search_metrics VALUES(1,?,?,?,?,?,?,?)')
            .run(new Date().toISOString(), cpuPercent, totals.readMs, totals.tokenizeMs, totals.writeMs, totals.processed, totals.skipped);
          console.log('[search] metrics', JSON.stringify({ cpuPercent, ...totals }));
          totals = { readMs: 0, tokenizeMs: 0, writeMs: 0, processed: 0, skipped: 0 };
          lastReport = now;
          lastCpu = process.cpuUsage();
        }
      }
    } catch (error: any) {
      if (String(error.code).startsWith('SQLITE_BUSY')) more = true;
      else console.warn('[search] index:', error.message);
    }
    const used = process.cpuUsage(cycleCpu);
    const rest = cpuRestMs((used.user + used.system) / 1000, performance.now() - cycleStarted);
    setTimeout(run, Math.max(more ? 25 : 1000, rest));
  };
  run();
}
process.on('disconnect', () => process.exit(0));
