import { execFile, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { StringDecoder } from 'string_decoder';

// Candidate aimux binaries, in priority order:
//   1. AIMUX_BIN env (explicit override)
//   2. ~/.local/bin/aimux (user-level install)
//   3. mobius/.venv-aimux/bin/aimux — the project venv provisioned by
//      start_product.py and used by ecosystem.config.js to run the bridge;
//      always present in this deployment.
//   4. bare 'aimux' on PATH (last resort, avoids ENOENT if none of the above exist)
const AIMUX_BIN_CANDIDATES = [
  process.env.AIMUX_BIN,
  path.join(os.homedir(), '.local', 'bin', 'aimux'),
  path.join(__dirname, '..', '..', '.venv-aimux', 'bin', 'aimux'),
];
const MAX_BUFFER = 1024 * 1024;
const REMOTE_FILE_READ_MAX_BYTES = Math.floor(1.5 * 1024 * 1024);
const REMOTE_FILE_WRITE_MAX_BYTES = 5 * 1024 * 1024;
const REMOTE_FILE_OUTPUT_MAX_BYTES = 3 * 1024 * 1024;
const REMOTE_FILE_DOWNLOAD_MAX_BYTES = 50 * 1024 * 1024;
const REMOTE_FILE_DOWNLOAD_TIMEOUT_MS = 600000;

function aimuxBin(): string {
  for (const candidate of AIMUX_BIN_CANDIDATES) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return 'aimux';
}

function cleanOneLine(value: any, { max = 200, required = false, field = '字段' }: { max?: number; required?: boolean; field?: string } = {}): string {
  const s = typeof value === 'string' ? value.trim() : '';
  if (required && !s) throw new Error(`${field} 不能为空`);
  if (s.length > max) throw new Error(`${field} 过长`);
  if (/[\r\n\0]/.test(s)) throw new Error(`${field} 不能包含换行`);
  return s;
}

function cleanRemoteName(value: any, { required = true }: { required?: boolean } = {}): string {
  const s = cleanOneLine(value, { max: 128, required, field: 'remote name' });
  if (!s) return '';
  if (!/^[A-Za-z0-9._@:-]+$/.test(s)) {
    throw new Error('remote name 只能包含字母、数字、点、下划线、@、冒号和短横线');
  }
  return s;
}

function cleanTimeout(value: any, fallback: any): string {
  const s = cleanOneLine(value || fallback, { max: 12, required: true, field: 'timeout' });
  if (!/^\d+(ms|s|m)?$/.test(s)) throw new Error('timeout 格式非法');
  return s;
}

function timeoutToMs(value: any): number {
  const m = String(value || '').match(/^(\d+)(ms|s|m)?$/);
  if (!m) return 5000;
  const n = Number(m[1]);
  const unit = m[2] || 's';
  if (unit === 'ms') return n;
  if (unit === 'm') return n * 60 * 1000;
  return n * 1000;
}

function cleanPort(value: any): number {
  const n = Number(value || 22);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error('port 必须是 1-65535 的整数');
  return n;
}

function cleanRemotePath(value: any): string {
  const s = typeof value === 'string' ? value.trim() : '';
  if (s.length > 1000) throw new Error('远程路径过长');
  if (/[\r\n\0]/.test(s)) throw new Error('远程路径不能包含换行');
  return s || '~';
}

function runAimux(args: string[], { timeoutMs = 60000, maxBuffer = MAX_BUFFER }: { timeoutMs?: number; maxBuffer?: number } = {}): Promise<any> {
  return new Promise((resolve) => {
    execFile(aimuxBin(), args, { timeout: timeoutMs, maxBuffer }, (error, stdout = '', stderr = '') => {
      const code = typeof error?.code === 'number' ? error.code : (error ? 1 : 0);
      resolve({
        ok: !error,
        exit_code: code,
        stdout: String(stdout || '').trim(),
        stderr: String(stderr || '').trim(),
        error: error ? (error.message || String(error)) : '',
      });
    });
  });
}

function runAimuxWithInput(
  args: string[],
  input: Buffer,
  { timeoutMs = 60000, maxBuffer = MAX_BUFFER }: { timeoutMs?: number; maxBuffer?: number } = {},
): Promise<any> {
  return new Promise((resolve) => {
    const child = spawn(aimuxBin(), args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes <= maxBuffer) stdout.push(chunk);
      else child.kill('SIGTERM');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes <= maxBuffer) stderr.push(chunk);
      else child.kill('SIGTERM');
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ ok: false, exit_code: 1, stdout: '', stderr: '', error: error.message || String(error) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const overflow = stdoutBytes > maxBuffer || stderrBytes > maxBuffer;
      resolve({
        ok: code === 0 && !timedOut && !overflow,
        exit_code: typeof code === 'number' ? code : 1,
        stdout: Buffer.concat(stdout).toString('utf8').trim(),
        stderr: Buffer.concat(stderr).toString('utf8').trim(),
        error: timedOut ? `aimux 命令超时 (${timeoutMs}ms)` : (overflow ? 'aimux 响应超过大小限制' : ''),
      });
    });
    child.stdin.end(input);
  });
}

function parseJsonOutput(result: any): any {
  const raw = result.stdout || result.stderr || '';
  if (!raw) return null;
  try { return JSON.parse(raw); }
  catch { return null; }
}

function normalizedRemoteRoot(value: any): string {
  const cleaned = cleanRemotePath(value);
  return cleaned === '~' ? '.' : cleaned;
}

function normalizeRemoteRelativePath(value: any): string {
  const raw = typeof value === 'string' ? value.trim().replace(/\\/g, '/') : '/';
  const rooted = raw.startsWith('/') ? raw : `/${raw}`;
  const parts = rooted.split('/').filter(Boolean);
  if (parts.some((part) => part === '.' || part === '..')) throw new Error('远程文件路径不能包含 . 或 ..');
  if (rooted.length > 2000 || /[\r\n\0]/.test(rooted)) throw new Error('远程文件路径格式非法');
  return parts.length ? `/${parts.join('/')}` : '/';
}

function remotePathSeparator(root: string): '/' | '\\' {
  return /^[A-Za-z]:[\\/]/.test(root) || (root.includes('\\') && !root.includes('/')) ? '\\' : '/';
}

function joinRemotePath(rootPath: any, relPath: any): string {
  const root = normalizedRemoteRoot(rootPath);
  const rel = normalizeRemoteRelativePath(relPath);
  if (rel === '/') return root;
  const separator = remotePathSeparator(root);
  const suffix = rel.slice(1).split('/').join(separator);
  const trimmedRoot = root.replace(/[\\/]+$/, '');
  return `${trimmedRoot || separator}${trimmedRoot ? separator : ''}${suffix}`;
}

function remoteBasename(value: any): string {
  const normalized = String(value || '').replace(/[\\/]+$/, '');
  return normalized.split(/[\\/]/).pop() || normalized;
}

function remoteParent(value: any): string {
  const pathValue = String(value || '').replace(/[\\/]+$/, '');
  const index = Math.max(pathValue.lastIndexOf('/'), pathValue.lastIndexOf('\\'));
  if (index < 0) return '.';
  if (index === 0) return pathValue[0];
  return pathValue.slice(0, index);
}

/*
 * Resident-broker fast path for file browsing.
 *
 * Spawning `aimux` for every directory costs ~0.8s of Python startup before the
 * request even leaves the host, which dominated each expand in the remote file
 * tree. The broker the CLI talks to is already resident, so bridge devices can
 * be served over its HTTP API directly. SSH remotes (not registered with the
 * broker) fall through to the CLI, which is why every helper below keeps that
 * path intact.
 */
function bridgeRuntimePath(): string {
  return process.env.AIMUX_BRIDGE_RUNTIME ||
    path.join(os.homedir(), '.aimux', 'bridge', 'runtime.json');
}

interface BridgeCallResult {
  data?: any;
  error?: string;
}

type RemoteSystemInfo = {
  cwd?: string;
  home?: string;
  path_style?: string;
};

const BRIDGE_SYSTEM_INFO_TTL_MS = 5 * 60 * 1000;
const bridgeSystemInfoCache = new Map<string, { expiresAt: number; info: RemoteSystemInfo }>();

/*
 * POST one files/<action> request to the resident broker.
 * Returns null when the remote turns out not to be a bridge device, so the
 * caller can retry through the CLI (SSH remotes and broker-down both land here).
 */
async function bridgeFileOp(
  remoteName: string,
  action: string,
  payload: any,
  timeoutMs: number,
): Promise<BridgeCallResult | null> {
  let runtime: any;
  try {
    runtime = JSON.parse(fs.readFileSync(bridgeRuntimePath(), 'utf8'));
  } catch {
    return null;
  }
  if (!runtime?.url || !runtime?.token) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(
      `${String(runtime.url).replace(/\/+$/, '')}/api/remotes/${encodeURIComponent(remoteName)}/files/${action}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${runtime.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ...payload, timeout: Math.max(1, Math.ceil(timeoutMs / 1000)) }),
        signal: controller.signal,
      },
    );
    const text = await resp.text();
    let body: any = null;
    try { body = text ? JSON.parse(text) : null; }
    catch { return null; }
    if (resp.ok && body) return { data: body };
    const message = String(body?.error?.message || body?.message || `aimux bridge HTTP ${resp.status}`);
    const kind = String(body?.error?.kind || '');
    // "bridge remote 'x' not found" = this is an SSH remote, not a bridge one.
    if (kind === 'not_found' && /bridge remote .* not found/i.test(message)) return null;
    if (kind === 'remote_disconnected') {
      return { error: '所选设备连接已失效。请重新连接原客户端后刷新，或选择当前会话绑定、项目登记的其他设备。' };
    }
    return { error: message };
  } catch {
    // Broker down / connection refused / timeout: let the CLI report it.
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/*
 * Ask a bridge client which directory relative file paths are resolved from.
 * file.list intentionally accepts relative paths, but older protocol responses
 * only echo relative entry paths. The browser must not label those values as
 * absolute paths, so resolve them from the client's own cwd/home instead.
 */
async function bridgeSystemInfo(remoteName: string, timeoutMs = 10000): Promise<RemoteSystemInfo | null> {
  const cached = bridgeSystemInfoCache.get(remoteName);
  if (cached && cached.expiresAt > Date.now()) return cached.info;
  let runtime: any;
  try {
    runtime = JSON.parse(fs.readFileSync(bridgeRuntimePath(), 'utf8'));
  } catch {
    return null;
  }
  if (!runtime?.url || !runtime?.token) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(
      `${String(runtime.url).replace(/\/+$/, '')}/api/remotes/${encodeURIComponent(remoteName)}/system-info`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${runtime.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ timeout: Math.max(1, Math.ceil(timeoutMs / 1000)) }),
        signal: controller.signal,
      },
    );
    if (!resp.ok) return null;
    const body = await resp.json();
    if (!body || typeof body !== 'object') return null;
    const info = body as RemoteSystemInfo;
    bridgeSystemInfoCache.set(remoteName, { expiresAt: Date.now() + BRIDGE_SYSTEM_INFO_TTL_MS, info });
    return info;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function isAbsoluteRemotePath(value: string): boolean {
  return value.startsWith('/') || value.startsWith('\\\\') || /^[A-Za-z]:[\\/]/.test(value);
}

function resolveRemotePathFromSystemInfo(value: string, info: RemoteSystemInfo): string {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (isAbsoluteRemotePath(raw)) return raw;
  const windows = info.path_style === 'windows' || /^[A-Za-z]:[\\/]/.test(String(info.cwd || info.home || ''));
  const pathApi = windows ? path.win32 : path.posix;
  const cwd = String(info.cwd || '').trim();
  const home = String(info.home || '').trim();
  let resolved = '';
  if (raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')) {
    if (!isAbsoluteRemotePath(home)) return '';
    resolved = raw === '~' ? home : pathApi.resolve(home, raw.slice(2));
  } else {
    if (!isAbsoluteRemotePath(cwd)) return '';
    resolved = pathApi.resolve(cwd, raw);
  }
  return isAbsoluteRemotePath(resolved) ? resolved : '';
}

async function aimuxFileList(remoteName: string, targetPath: string, timeoutMs = 70000): Promise<any> {
  // ✨ 浏览不需要摘要: 带 sha256 意味着远端把每个文件完整读一遍 (5GB 目录要十几秒)
  // ✨ Browsing needs no digest: hashing reads every file end to end
  const fast = await bridgeFileOp(
    remoteName,
    'list',
    { path: targetPath, recursive: false, digest: false },
    timeoutMs,
  );
  if (fast?.data) {
    if (!Array.isArray(fast.data.entries)) throw new Error('aimux bridge 返回的文件列表格式异常');
    return { ...fast.data, __mobius_bridge: true };
  }
  if (fast?.error) throw new Error(fast.error);
  const result = await runAimux(
    ['file', 'list', remoteName, '--path', targetPath, '--json', '--no-digest'],
    { timeoutMs, maxBuffer: REMOTE_FILE_OUTPUT_MAX_BYTES },
  );
  const data = parseJsonOutput(result);
  if (!result.ok || !data || !Array.isArray(data.entries)) throw new Error(resultMessage(result));
  return { ...data, __mobius_bridge: false };
}

async function aimuxFileStat(remoteName: string, targetPath: string, timeoutMs = 70000): Promise<any> {
  const fast = await bridgeFileOp(remoteName, 'stat', { path: targetPath }, timeoutMs);
  if (fast?.data) {
    if (typeof fast.data.exists !== 'boolean') throw new Error('aimux bridge 返回的文件信息格式异常');
    return fast.data;
  }
  if (fast?.error) throw new Error(fast.error);
  const result = await runAimux(
    ['file', 'stat', remoteName, '--path', targetPath, '--json'],
    { timeoutMs },
  );
  const stat = parseJsonOutput(result);
  if (!result.ok) throw new Error(resultMessage(result));
  return stat;
}

async function aimuxFileReadB64(
  remoteName: string,
  targetPath: string,
  timeoutMs: number,
  maxBuffer: number,
): Promise<string> {
  const fast = await bridgeFileOp(remoteName, 'read', { path: targetPath }, timeoutMs);
  if (fast?.data) {
    if (typeof fast.data.content_b64 !== 'string') throw new Error('aimux bridge 返回的文件内容格式异常');
    return fast.data.content_b64;
  }
  if (fast?.error) throw new Error(fast.error);
  const result = await runAimux(
    ['file', 'read', remoteName, '--path', targetPath, '--b64'],
    { timeoutMs, maxBuffer },
  );
  if (!result.ok) throw new Error(resultMessage(result));
  return result.stdout || '';
}

function resultMessage(result: any): string {
  const parsed = parseJsonOutput(result);
  if (parsed?.error?.message) return parsed.error.message;
  if (parsed?.message) return parsed.message;
  const message = result.stderr || result.stdout || result.error || 'aimux remote 命令执行失败';
  if (/not found in ~\/\.ssh\/config or bridge registry/i.test(message)) {
    return '所选设备连接已失效。请重新连接原客户端后刷新，或选择当前会话绑定、项目登记的其他设备。';
  }
  return message;
}

function normalizeRemote(item: any): any {
  return {
    name: String(item?.name || ''),
    type: String(item?.type || ''),
    user: String(item?.user || ''),
    hostname: String(item?.hostname || ''),
    port: Number(item?.port || 22),
    status: String(item?.status || ''),
    rtt_ms: typeof item?.rtt_ms === 'number' ? item.rtt_ms : null,
  };
}

async function listRemotes(): Promise<any[]> {
  const result = await runAimux(['remote', 'ls', '--json'], { timeoutMs: 70000 });
  const data = parseJsonOutput(result);
  if (!result.ok && !Array.isArray(data)) throw new Error(resultMessage(result));
  if (!Array.isArray(data)) throw new Error('aimux remote ls 返回格式异常');
  return data.map(normalizeRemote).filter((item: any) => item.name);
}

async function streamRemotes(
  onEvent: (event: any) => void,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(aimuxBin(), ['remote', 'ls', '--stream'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const decoder = new StringDecoder('utf8');
    let stdoutBuffer = '';
    let stderr = '';
    let outputBytes = 0;
    let settled = false;
    let timedOut = false;

    const abortError = () => {
      const error = new Error('aimux remote 流扫描已取消');
      error.name = 'AbortError';
      return error;
    };
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve();
    };
    const abort = () => {
      child.kill('SIGTERM');
      finish(abortError());
    };
    const handleLine = (line: string) => {
      if (!line.trim()) return;
      let event: any;
      try { event = JSON.parse(line); }
      catch { throw new Error('aimux remote 流返回了无效 JSON'); }
      if (!event || typeof event.event !== 'string') return;
      if (event.event === 'remote') {
        const remote = normalizeRemote(event.remote);
        if (!remote.name) return;
        onEvent({ ...event, remote });
        return;
      }
      onEvent(event);
    };
    const drainLines = () => {
      let newline: number;
      while ((newline = stdoutBuffer.indexOf('\n')) >= 0) {
        const line = stdoutBuffer.slice(0, newline).replace(/\r$/, '');
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        handleLine(line);
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, 70000);
    if (signal?.aborted) {
      abort();
      return;
    }
    signal?.addEventListener('abort', abort, { once: true });

    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return;
      outputBytes += chunk.length;
      if (outputBytes > REMOTE_FILE_OUTPUT_MAX_BYTES) {
        child.kill('SIGTERM');
        finish(new Error('aimux remote 流响应超过大小限制'));
        return;
      }
      try {
        stdoutBuffer += decoder.write(chunk);
        drainLines();
      } catch (error) {
        child.kill('SIGTERM');
        finish(error as Error);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_BUFFER) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => finish(error));
    child.on('close', (code) => {
      if (settled) return;
      try {
        stdoutBuffer += decoder.end();
        if (stdoutBuffer.trim()) handleLine(stdoutBuffer.replace(/\r$/, ''));
      } catch (error) {
        finish(error as Error);
        return;
      }
      if (timedOut) finish(new Error('aimux remote 流扫描超时'));
      else if (code !== 0) finish(new Error(stderr.trim() || `aimux remote 流扫描失败 (code=${code})`));
      else finish();
    });
  });
}

async function testRemote(name: any, timeout: any): Promise<any> {
  const remoteName = cleanRemoteName(name);
  const timeoutValue = cleanTimeout(timeout, '5s');
  const result = await runAimux(['remote', 'test', remoteName, '--timeout', timeoutValue, '--json'], { timeoutMs: 20000 });
  const data = parseJsonOutput(result);
  return {
    ok: result.ok,
    exit_code: result.exit_code,
    remote: remoteName,
    result: data || null,
    stdout: data ? '' : result.stdout,
    stderr: data ? '' : result.stderr,
    message: data ? '' : (result.ok ? '' : resultMessage(result)),
  };
}

async function hardwareRemote(name: any, timeout: any): Promise<any> {
  const remoteName = cleanRemoteName(name);
  const timeoutValue = cleanTimeout(timeout, '10s');
  const result = await runAimux(['remote', 'hardware', remoteName, '--timeout', timeoutValue, '--json'], { timeoutMs: 30000 });
  const data = parseJsonOutput(result);
  return {
    ok: result.ok,
    exit_code: result.exit_code,
    remote: remoteName,
    result: data || null,
    stdout: data ? '' : result.stdout,
    stderr: data ? '' : result.stderr,
    message: result.ok ? '' : resultMessage(result),
  };
}

async function browseRemotePath(name: any, remotePath: any, timeout: any): Promise<any> {
  const remoteName = cleanRemoteName(name);
  const targetPath = normalizedRemoteRoot(remotePath);
  const timeoutValue = cleanTimeout(timeout, '8s');
  const data = await aimuxFileList(remoteName, targetPath, Math.max(3000, timeoutToMs(timeoutValue) + 2000));
  const resolvedPath = typeof data.path === 'string' && data.path ? data.path : targetPath;
  const entries = data.entries
    .filter((entry: any) => entry?.type === 'dir')
    .map((entry: any) => {
      const entryPath = String(entry.path || joinRemotePath(resolvedPath, `/${entry.name || ''}`));
      return { name: String(entry.name || remoteBasename(entryPath)), path: entryPath };
    })
    .filter((entry: any) => entry.name)
    .sort((a: any, b: any) => a.name.localeCompare(b.name));
  return {
    remote: remoteName,
    requested_path: targetPath,
    path: resolvedPath,
    parent: remoteParent(resolvedPath),
    entries,
  };
}

async function listRemoteFiles(name: any, rootPath: any, relPath: any): Promise<any> {
  const remoteName = cleanRemoteName(name);
  const relativePath = normalizeRemoteRelativePath(relPath);
  const targetPath = joinRemotePath(rootPath, relativePath);
  const data = await aimuxFileList(remoteName, targetPath);
  const rawListedPath = typeof data.path === 'string' && data.path ? data.path : targetPath;
  let systemInfo: RemoteSystemInfo | null = null;
  if (data.__mobius_bridge && !isAbsoluteRemotePath(rawListedPath)) {
    systemInfo = await bridgeSystemInfo(remoteName);
    if (!systemInfo) throw new Error('无法从 aimux bridge 解析远程绝对路径，请升级或重新连接远端客户端');
  }
  const listedPath = isAbsoluteRemotePath(rawListedPath)
    ? rawListedPath
    : resolveRemotePathFromSystemInfo(rawListedPath, systemInfo || {});
  if (!listedPath || !isAbsoluteRemotePath(listedPath)) {
    throw new Error('无法解析远程目录的绝对路径');
  }
  const entries = data.entries
    .filter((entry: any) => entry?.type === 'dir' || entry?.type === 'file')
    .map((entry: any) => {
      const rawEntryPath = String(entry.path || '');
      const entryName = String(entry.name || remoteBasename(rawEntryPath));
      const entryPath = rawEntryPath
        ? (isAbsoluteRemotePath(rawEntryPath)
          ? rawEntryPath
          : (isAbsoluteRemotePath(rawListedPath)
            ? joinRemotePath(listedPath, `/${rawEntryPath.replace(/\\/g, '/')}`)
            : resolveRemotePathFromSystemInfo(rawEntryPath, systemInfo || {})))
        : joinRemotePath(listedPath, `/${entryName}`);
      const childRel = relativePath === '/' ? `/${entryName}` : `${relativePath}/${entryName}`;
      return {
        name: entryName,
        type: entry.type === 'dir' ? 'dir' : 'file',
        size: entry.type === 'file' ? Number(entry.size || 0) : null,
        modified: Number(entry.mtime || 0) > 0 ? new Date(Number(entry.mtime) * 1000).toISOString() : '',
        abs_path: entryPath,
        rel_path: childRel,
      };
    })
    .filter((entry: any) => entry.name)
    .sort((a: any, b: any) => a.type !== b.type ? (a.type === 'dir' ? -1 : 1) : a.name.localeCompare(b.name));
  if (entries.some((entry: any) => !isAbsoluteRemotePath(entry.abs_path))) {
    throw new Error('aimux bridge 返回了无法解析的相对文件路径');
  }
  return {
    remote: remoteName,
    root_path: normalizedRemoteRoot(rootPath),
    absolute_root_path: relativePath === '/'
      ? listedPath
      : resolveRemotePathFromSystemInfo(normalizedRemoteRoot(rootPath), systemInfo || {}) || normalizedRemoteRoot(rootPath),
    path: relativePath,
    remote_path: listedPath,
    entries,
  };
}

async function readRemoteFile(name: any, rootPath: any, relPath: any): Promise<any> {
  const remoteName = cleanRemoteName(name);
  const relativePath = normalizeRemoteRelativePath(relPath);
  if (relativePath === '/') throw new Error('请选择远程文件');
  const targetPath = joinRemotePath(rootPath, relativePath);
  const stat = await aimuxFileStat(remoteName, targetPath);
  if (!stat?.exists) throw new Error('远程文件不存在');
  if (stat.type !== 'file') throw new Error('目标不是文件');
  const size = Number(stat.size || 0);
  if (size > REMOTE_FILE_READ_MAX_BYTES) {
    return {
      remote: remoteName,
      root_path: normalizedRemoteRoot(rootPath),
      path: relativePath,
      name: remoteBasename(targetPath),
      abs_path: targetPath,
      size,
      content: '',
      truncated: true,
      binary: false,
    };
  }
  const contentB64 = await aimuxFileReadB64(
    remoteName,
    targetPath,
    180000,
    REMOTE_FILE_OUTPUT_MAX_BYTES,
  );
  let buffer: Buffer;
  try { buffer = Buffer.from(contentB64, 'base64'); }
  catch { throw new Error('aimux 返回的远程文件内容格式异常'); }
  const binary = buffer.indexOf(0) !== -1;
  return {
    remote: remoteName,
    root_path: normalizedRemoteRoot(rootPath),
    path: relativePath,
    name: remoteBasename(targetPath),
    abs_path: targetPath,
    size,
    content: binary ? '' : buffer.toString('utf8'),
    truncated: false,
    binary,
  };
}

/*
 * Fetch one remote file as raw bytes for download.
 * Unlike readRemoteFile (preview: 1.5MB cap, binary refused) this returns the
 * full buffer up to a 50MB download cap, so tar.gz / zip / binaries work.
 * stat is checked first so oversized files fail fast with a clear message.
 */
async function readRemoteFileRaw(name: any, rootPath: any, relPath: any): Promise<Buffer> {
  const remoteName = cleanRemoteName(name);
  const relativePath = normalizeRemoteRelativePath(relPath);
  if (relativePath === '/') throw new Error('请选择远程文件');
  const targetPath = joinRemotePath(rootPath, relativePath);
  const stat = await aimuxFileStat(remoteName, targetPath);
  if (!stat?.exists) throw new Error('远程文件不存在');
  if (stat.type !== 'file') throw new Error('目标不是文件');
  const size = Number(stat.size || 0);
  if (size > REMOTE_FILE_DOWNLOAD_MAX_BYTES) {
    throw new Error(`远程文件过大 (${size} 字节)，超过 ${REMOTE_FILE_DOWNLOAD_MAX_BYTES} 下载上限`);
  }
  // ✨ maxBuffer 必须覆盖 base64 展宽 (4/3) 再留余量, 否则文件还没读完就被截断
  // ✨ maxBuffer must cover the base64 inflation (4/3) plus headroom, or the read is truncated mid-flight
  const contentB64 = await aimuxFileReadB64(
    remoteName,
    targetPath,
    REMOTE_FILE_DOWNLOAD_TIMEOUT_MS,
    Math.ceil(size * 2) + 1024,
  );
  let buffer: Buffer;
  try { buffer = Buffer.from(contentB64, 'base64'); }
  catch { throw new Error('aimux 返回的远程文件内容格式异常'); }
  if (size > 0 && buffer.length !== size) {
    throw new Error(`远程文件读取不完整 (${buffer.length}/${size} 字节)`);
  }
  return buffer;
}

async function writeRemoteFile(name: any, rootPath: any, relPath: any, content: any): Promise<any> {
  const remoteName = cleanRemoteName(name);
  const relativePath = normalizeRemoteRelativePath(relPath);
  if (relativePath === '/') throw new Error('请选择远程文件');
  if (typeof content !== 'string') throw new Error('content 必须是字符串');
  const data = Buffer.from(content, 'utf8');
  if (data.length > REMOTE_FILE_WRITE_MAX_BYTES) {
    throw new Error(`远程文件过大 (${data.length} 字节)，超过 ${REMOTE_FILE_WRITE_MAX_BYTES} 上限`);
  }
  const targetPath = joinRemotePath(rootPath, relativePath);
  const stat = await aimuxFileStat(remoteName, targetPath);
  if (!stat?.exists) throw new Error('远程文件不存在');
  if (stat.type !== 'file') throw new Error('目标不是文件');
  const result = await runAimuxWithInput(
    ['file', 'write', remoteName, '--path', targetPath, '--stdin'],
    data,
    { timeoutMs: 180000 },
  );
  if (!result.ok) throw new Error(resultMessage(result));
  return {
    remote: remoteName,
    root_path: normalizedRemoteRoot(rootPath),
    path: relativePath,
    name: remoteBasename(targetPath),
    abs_path: targetPath,
    size: data.length,
    saved: true,
  };
}

async function addRemote({ host, user, port, name, identity, timeout }: any = {}): Promise<any> {
  const cleanHost = cleanOneLine(host, { max: 255, required: true, field: 'host' });
  const cleanUser = cleanOneLine(user, { max: 128, required: true, field: 'user' });
  const cleanName = cleanRemoteName(name, { required: false });
  const cleanIdentity = cleanOneLine(identity, { max: 500, required: false, field: 'identity' });
  const cleanTimeoutValue = cleanTimeout(timeout, '5s');
  const cleanPortValue = cleanPort(port);

  const args = [
    'remote', 'add',
    '--host', cleanHost,
    '--user', cleanUser,
    '--port', String(cleanPortValue),
    '--timeout', cleanTimeoutValue,
  ];
  if (cleanName) args.push('--name', cleanName);
  if (cleanIdentity) args.push('--identity', cleanIdentity);

  const result = await runAimux(args, { timeoutMs: 30000 });
  if (!result.ok) {
    const err: any = new Error(resultMessage(result));
    err.result = result;
    throw err;
  }
  return {
    ok: true,
    stdout: result.stdout,
    stderr: result.stderr,
    name: cleanName || cleanHost,
  };
}

/**
 * Remove one SSH host alias from ~/.ssh/config.
 *
 * aimux's CLI only has remote ls/test/hardware/add, no remove, so the asymmetric
 * delete lives here and edits ~/.ssh/config, the single source of truth.
 *
 * The first version only matched a lone "Host <name>" line preceded by an
 * "# Added by aimux at" marker, so two common shapes came back as "not found"
 * while the panel still offered the button on every row:
 *   - "Host a b": aimux lists every alias as its own remote, so removing one
 *     alias must only drop it from the Host line and keep the block for siblings;
 *   - hand-written blocks are removable too: the file is backed up first and the
 *     frontend asks for confirmation, so a stray click cannot silently kill a
 *     host the user depends on (the git host, the office jump box).
 */
function removeRemote(name: string): any {
  const remoteName = cleanRemoteName(name);
  const configPath = path.join(os.homedir(), '.ssh', 'config');
  if (!fs.existsSync(configPath)) throw new Error('未找到 SSH 配置文件, 无法移除该主机');
  const original = fs.readFileSync(configPath, 'utf8');
  const lines = original.split('\n');

  // 找包含该别名的 "Host ..." 行; "Host a b" 一行多别名时 aimux 会把每个别名各列一台
  // Locate the "Host ..." line carrying this alias; aimux lists every alias of a multi-alias line as its own remote
  let hostIdx = -1;
  let patterns: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\s*Host\s+(.+?)\s*$/i);
    if (!m) continue;
    const list = m[1].split(/\s+/).filter(Boolean);
    if (list.includes(remoteName)) { hostIdx = i; patterns = list; break; }
  }
  if (hostIdx < 0) throw new Error(`SSH 配置里没有主机 ${remoteName}`);

  // 往上找最近的非空行 —— aimux 追加块时紧挨着写的是 "# Added by aimux at <ts>".
  // Nearest non-empty line above: aimux writes "# Added by aimux at <ts>" right before blocks it appends.
  let markerIdx = -1;
  for (let i = hostIdx - 1; i >= 0; i--) {
    if (!lines[i].trim()) continue;
    if (lines[i].trim().startsWith('# Added by aimux at ')) markerIdx = i;
    break;
  }
  const managed = markerIdx >= 0;

  const ts = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const backupPath = `${configPath}.aimux.bak.${ts}`;
  fs.copyFileSync(configPath, backupPath);

  let kept: string[];
  let aliased = false;
  if (patterns.length > 1) {
    // ✨ 多别名行只摘掉这一个别名, 块本身连同缩进选项留给兄弟别名
    // ✨ Drop only this alias from a multi-alias Host line; the block and its indented options stay for the siblings
    const indent = (lines[hostIdx].match(/^\s*/) || [''])[0];
    kept = lines.slice();
    kept[hostIdx] = `${indent}Host ${patterns.filter(p => p !== remoteName).join(' ')}`;
    aliased = true;
  } else {
    // 块尾 = 下一个 Host/Match 行 (或文件末尾). 中间的缩进选项行一并删掉.
    // Block end = next Host/Match line (or EOF); indented option lines in between go too.
    let startIdx = managed ? markerIdx : hostIdx;
    let endIdx = hostIdx + 1;
    while (endIdx < lines.length && !/^\s*(Host|Match)\s+/i.test(lines[endIdx])) endIdx++;
    // aimux 追加的块前有一个空行 (与标记一起写的), 一并删掉; 手写块的前导空行是分隔符, 留着
    // aimux appends a blank line with the marker, drop it too; a hand-written block's leading blank is a separator, keep it
    if (managed && startIdx > 0 && !lines[startIdx - 1].trim()) startIdx--;
    kept = lines.slice(0, startIdx).concat(lines.slice(endIdx));
    // 删掉文件开头或结尾多出来的空行
    // Trim the stray blank lines left at the top or bottom of the file
    while (kept.length && !kept[0].trim()) kept.shift();
    while (kept.length && !kept[kept.length - 1].trim()) kept.pop();
  }

  // ✨ 写回时保持与原文件一致的结尾换行 (摘别名路径 join 后已自带, 整块删除路径已 pop 掉尾部空行)
  // ✨ Keep the original trailing newline: the alias path already has it after join, the whole-block path popped it
  let output = kept.join('\n');
  if (kept.length && original.endsWith('\n') && !output.endsWith('\n')) output += '\n';
  fs.writeFileSync(configPath, output, { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(configPath, 0o600); } catch { /* 权限收紧失败不阻塞删除 */ }
  return { ok: true, name: remoteName, backup: backupPath, managed, aliased };
}

export {
  listRemotes,
  streamRemotes,
  testRemote,
  hardwareRemote,
  browseRemotePath,
  listRemoteFiles,
  readRemoteFile,
  readRemoteFileRaw,
  writeRemoteFile,
  addRemote,
  removeRemote,
};
