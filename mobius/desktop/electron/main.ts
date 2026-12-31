// Mobius Desktop 主进程：登录 → 保证 aimux → reverse connect → loadURL 远程 web UI。
// 退出时停止 watchdog 续租；显式关闭、升级和注销时终止守护进程。
// Exit stops watchdog renewal; explicit disable, upgrade and logout terminate the daemon.
import { app, BrowserWindow, Menu, ipcMain, shell, dialog, session, screen, type WebPreferences } from "electron";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as net from "node:net";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as os from "node:os";
import * as fs from "node:fs";
import { loadCreds, saveCreds, clearCreds, loadServerUrl, saveServerUrl, loadServerFromOldCreds, type StoredCreds } from "./lib/secrets";
import { gatherHostInfo, type BootData } from "./lib/host-info";
import { ensureAimux, upgradeAimux, getAimuxVersion, fetchAimuxTarget, aimuxExe, venvDir, hasBundledPython, type InstallProgress } from "./lib/python-runtime";
import { aimuxWorkspaceHash, type GuiMode } from "../../tui/src/lib/aimux-protocol";
import { windowsElevated } from "../../tui/src/lib/windows-admin";
import { resolveDirectoryLogin, startExternalLogin } from "../../tui/src/external-login";
import { exchangeExternalLogin } from "../../tui/src/api";
import { AimuxSupervisor, aimuxLogPath, appendAimuxLog, type AimuxStatus, type BridgeProbe } from "./lib/aimux-supervisor";
import { getProjectLocalPath, setProjectLocalPath, getProjectWorkMode, setProjectWorkMode, sanitizeName, findLocalProjectForPath, findSharedProjectForPath, bindSharedProjectPath } from "./lib/project-paths";
import { ensureWindowsContextMenu, openPathArgument, ELEVATED_FLAG } from "./lib/windows-context-menu";
import { ensureWindowsUninstallEntry } from "./lib/windows-uninstall";
import { FileOpError, validateNewName, assertNoSymlink, isDirEqualOrChild, copyEntryRecursive } from "./lib/project-file-ops";
import { getAimuxEnabled, setAimuxEnabled, getLastRoute, getAimuxGuiMode, setAimuxGuiMode } from "./lib/desktop-settings";
import { createStatusWindow } from "./status-window";
import { TabManager } from "./lib/tab-manager";
import { changeWebContentsZoom, installWebContentsShortcuts } from "./lib/web-contents-shortcuts";

const currentDir = dirname(fileURLToPath(import.meta.url));
const isMac = process.platform === "darwin";

let mainWindow: BrowserWindow | null = null;
let supervisor: AimuxSupervisor | null = null;
let creds: StoredCreds | null = null;
let serverUrl: string | null = null;
let lastStatus: AimuxStatus = { state: "stopped" };
let installing = false;
let updatingAimux = false;
let directoryLoginPending = false;

let windowDragTimer: NodeJS.Timeout | null = null;
// aimux 反向连接开关（持久化于 userData/desktop-settings.json，默认开）。
// 关闭后本机不再作为可调度节点连入 mobius，桌面端其他功能不受影响。
let aimuxEnabled = true;
let pendingOpenPath: string | null = openPathArgument();

// 多 tab 编排（实验版 0.0.12）。每个 tab = 一个独立 WebContentsView，挂 mainWindow.contentView。
let tabManager: TabManager | null = null;
// mainWindow.webContents 降级为空白容器（内容全在子 view）后的占位页。
const ABOUT_BLANK = "about:blank";

type PortForwardEntry = {
  remotePort: number;
  localPort: number;
  child: ChildProcess;
};

const portForwards = new Map<number, PortForwardEntry>();

/** 每个 tab view 复用的 webPreferences（与原 mainWindow 同配置：ESM preload 需 sandbox:false）。 */
function tabWebPreferences(): WebPreferences {
  return {
    preload: join(currentDir, "../preload/index.mjs"),
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: false,
    webSecurity: true,
  };
}

/** 延迟创建 TabManager（依赖 mainWindow + creds 就绪）。幂等。 */
function ensureTabManager(): void {
  if (tabManager || !mainWindow || !creds) return;
  tabManager = new TabManager({
    window: () => mainWindow,
    serverOrigin: () => serverOrigin(),
    username: () => creds?.username || "",
    homePath: () => `/u/${encodeURIComponent(creds?.username || "user")}`,
    webPreferences: tabWebPreferences(),
    openExternal: (url) => { void shell.openExternal(url); },
    openDetached: (url) => openDetachedCodeServerWindow(url),
  });
}

function openDetachedCodeServerWindow(url: string): void {
  const origin = serverOrigin();
  const isCodeServerUrl = (target: string) => target === origin + "/code-server" || target.startsWith(origin + "/code-server/");
  if (!origin || !isCodeServerUrl(url)) {
    void shell.openExternal(url);
    return;
  }
  const child = new BrowserWindow({
    width: 1320,
    height: 920,
    minWidth: 900,
    minHeight: 640,
    title: "Mobius Code Server",
    autoHideMenuBar: true,
    backgroundColor: "#1e1e1e",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });
  child.webContents.setWindowOpenHandler(({ url: nextUrl }) => {
    if (isCodeServerUrl(nextUrl)) openDetachedCodeServerWindow(nextUrl);
    else void shell.openExternal(nextUrl);
    return { action: "deny" };
  });
  child.webContents.on("will-navigate", (e, nextUrl) => {
    if (isCodeServerUrl(nextUrl)) return;
    e.preventDefault();
    void shell.openExternal(nextUrl);
  });
  installWebContentsShortcuts(child.webContents);
  child.loadURL(url).catch((error) => {
    dialog.showErrorBox("code-server 打开失败", error?.message || String(error));
    try { child.close(); } catch { /* ignore */ }
  });
}

// aimux 日志环形缓冲（供状态面板查看历史 + 失败原因）
const LOG_MAX = 300;
const logBuffer: string[] = [];
function broadcast(channel: string, payload: unknown): void {
  // 主窗口容器 + aimux 状态窗口等所有窗口，再 + 所有 tab view（每个 tab 页面都要收 aimux 状态/窗口状态）。
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) {
      try { w.webContents.send(channel, payload); } catch { /* 窗口可能正在加载 */ }
    }
  }
  tabManager?.sendToAllViews(channel, payload);
}
function appendLog(line: string): void {
  logBuffer.push(line);
  if (logBuffer.length > LOG_MAX) logBuffer.splice(0, logBuffer.length - LOG_MAX);
  broadcast("aimux:log", line);
}

function appendAimuxLine(line: string): void {
  appendLog(line);
  appendAimuxLog(`${line}\n`);
}

function stopWindowDrag(): void {
  if (windowDragTimer) {
    clearInterval(windowDragTimer);
    windowDragTimer = null;
  }
}

function serverOrigin(): string {
  return (serverUrl || "").replace(/\/$/, "");
}

function defaultIdentifier(): string {
  const host = os.hostname().toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
  return `${getAimuxGuiMode() === "off" ? "desktop" : "gui-desktop"}-${host || "pc"}-${aimuxWorkspaceHash(undefined, app.getPath("userData"))}`;
}

function resolveLocalProjectPath(projectId: string, rawPath: unknown = "/"): { error: string } | { root: string; relPath: string; absPath: string } {
  const saved = getProjectLocalPath(serverOrigin(), projectId);
  if (!saved) return { error: "未绑定本机工作路径" };
  const root = resolve(saved);
  try {
    if (!fs.existsSync(root)) fs.mkdirSync(root, { recursive: true });
  } catch (e) {
    return { error: (e as Error).message || "本机工作路径不可用" };
  }
  const relPathRaw = String(rawPath || "/").replace(/\.\./g, "");
  const absPath = resolve(root, relPathRaw.replace(/^[/\\]+/, ""));
  if (absPath !== root && !absPath.startsWith(root + sep)) return { error: "Access denied" };
  return { root, relPath: "/" + relative(root, absPath).replace(/\\/g, "/"), absPath };
}

// ——— 项目本地路径绑定状态（供前端 ProjectPathBindGate 拉取决定是否弹绑定弹窗）———
// 取代旧版主进程注入 overlay：前端在进入项目页时调 project:bind-status，未绑定则自己渲染弹窗。
async function fetchProjectName(server: string, projectId: string): Promise<string> {
  if (!creds) return projectId;
  try {
    const res = await fetch(`${server}/api/projects`, { headers: { Authorization: `Bearer ${creds.jwt}` } });
    if (!res.ok) return projectId;
    const data = await res.json();
    const list: unknown[] = Array.isArray(data) ? data : (data as { projects?: unknown[] }).projects || [];
    const p = list.find((x) => (x as { id?: string }).id === projectId) as { name?: string } | undefined;
    return p?.name || projectId;
  } catch {
    return projectId;
  }
}

/** Resolve a Windows Explorer path through Electron bindings or an exact TUI cwd mapping. */
async function openRequestedPath(rawPath: string): Promise<void> {
  const candidate = String(rawPath || "").trim();
  if (!candidate || !tabManager || !creds) return;
  const target = resolve(candidate);
  let route = `/welcome?path=${encodeURIComponent(target)}`;
  const localMatch = findLocalProjectForPath(serverOrigin(), target);
  const sharedMatch = localMatch ? null : findSharedProjectForPath(target);
  const match = localMatch || sharedMatch;
  if (match) {
    try {
      const res = await fetch(`${serverOrigin()}/api/projects`, { headers: { Authorization: `Bearer ${creds.jwt}` } });
      const data = await res.json().catch(() => ({}));
      const projects: any[] = Array.isArray(data) ? data : (data?.projects || []);
      const project = projects.find((p) => String(p?.id || "") === match.projectId);
      if (project) {
        route = `/u/${encodeURIComponent(creds.username)}/p/${encodeURIComponent(match.projectId)}`;
      }
    } catch { /* server unavailable: leave the welcome flow with the path */ }
  }
  tabManager.createTab(route, { activate: true });
}

// ——— 状态分发：推给 web UI（前端 AimuxStatusBadge 通过 IPC 接收，不再由主进程注入徽标）———
function emitStatus(s: AimuxStatus): void {
  lastStatus = s;
  broadcast("aimux:status-changed", s);
  if (s.detail) appendLog(`[${s.state}] ${s.detail}`);
}

async function probeAimuxBridgeConnection(identifier: string): Promise<BridgeProbe> {
  if (!creds || !serverUrl) return { connected: false, authError: false };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4000);
  try {
    const response = await fetch(`${serverOrigin()}/aimux_bridge/api/remotes/${encodeURIComponent(identifier)}/connection`, {
      headers: { Authorization: `Bearer ${creds.jwt}` },
      signal: controller.signal,
    });
    if (!response.ok) return { connected: false, authError: response.status === 401 || response.status === 403 };
    const data = await response.json() as { identifier?: unknown; event_stream_connected?: unknown };
    return { connected: data.identifier === identifier && data.event_stream_connected === true, authError: false };
  } catch {
    return { connected: false, authError: false };
  } finally {
    clearTimeout(timeout);
  }
}

// ——— 登录 ———
async function doLogin(serverRaw: string, username: string, password: string): Promise<StoredCreds | { error: string }> {
  const server = serverRaw.replace(/\/$/, "");
  if (!/^https?:\/\//.test(server)) {
    return { error: "服务 URL 需以 http:// 或 https:// 开头" };
  }
  try {
    const res = await fetch(`${server}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    if (!res.ok) {
      const t = await res.text().catch(() => "");
      return { error: `登录失败 (${res.status}): ${t.slice(0, 200)}` };
    }
    const data = (await res.json()) as Record<string, unknown>;
    const token = (data.token || data.jwt || data.access_token) as string | undefined;
    const user = (data.user || data) as StoredCreds["user"];
    if (!token) return { error: "登录响应缺少 token" };
    const identifier = defaultIdentifier();
    return { username, password, jwt: token, user, identifier };
  } catch (e) {
    return { error: `登录请求失败: ${(e as Error).message}` };
  }
}

function buildSupervisor(): AimuxSupervisor | null {
  if (!creds) return null;
  const exe = aimuxExe();
  if (!fs.existsSync(exe)) return null;
  const connectionCreds = creds;
  const connectionServer = serverOrigin();
  return new AimuxSupervisor({
    guiMode: getAimuxGuiMode(),
    aimuxExe: exe,
    bridgeUrl: `${serverOrigin()}/aimux_bridge`,
    token: creds.jwt,
    identifier: creds.identifier,
    onStatus: emitStatus,
    onLog: (line) => appendLog(line),
    probeBridgeConnection: () => probeAimuxBridgeConnection(connectionCreds.identifier),
    onTokenExpired: async () => {
      if (connectionCreds.nutshellAiOrigin || creds !== connectionCreds || serverOrigin() !== connectionServer) return null;
      const r = await doLogin(connectionServer, connectionCreds.username, connectionCreds.password);
      if ("error" in r || creds !== connectionCreds || serverOrigin() !== connectionServer) return null;
      creds.jwt = r.jwt;
      saveCreds(creds);
      return r.jwt;
    },
    runtimePath: join(app.getPath("userData"), "aimux-runtime", `${aimuxWorkspaceHash(undefined, `${app.getPath("userData")}/${encodeURIComponent(serverOrigin())}/${encodeURIComponent(creds.username)}`)}.json`),
  });
}

function normalizePort(value: unknown): number | null {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return port;
}

function isPortForwardAlive(entry: PortForwardEntry): boolean {
  return !!entry.child.pid && entry.child.exitCode === null && !entry.child.killed;
}

function localPortUrl(port: number): string {
  return `http://127.0.0.1:${port}/`;
}

function findFreeLocalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error("无法分配本地端口"));
      });
    });
  });
}

function waitForTcpPort(port: number, timeoutMs = 12000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tryConnect = () => {
      const socket = net.createConnection({ host: "127.0.0.1", port });
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        if (!err) {
          resolve();
          return;
        }
        if (Date.now() >= deadline) {
          reject(new Error(`本地端口 ${port} 未在 ${timeoutMs}ms 内就绪`));
          return;
        }
        setTimeout(tryConnect, 250);
      };
      socket.setTimeout(1000, () => done(new Error("timeout")));
      socket.on("connect", () => done());
      socket.on("error", (err) => done(err));
    };
    tryConnect();
  });
}

/** 通用的“确保 aimux 就绪”包装：带 installing 互斥锁 + emitStatus 进度 + 日志。
 *  port-forward / reconnect / sync-reload 在检测到 aimux 未就绪时都调它重装，而非各自报错卡死。 */
async function ensureAimuxWithStatus(reason: string): Promise<{ ok: true } | { ok: false; error: string }> {
  if (installing) return { ok: false, error: "aimux 正在安装中，请稍后再试" };
  installing = true;
  const detail = reason === "port-forward" ? "正在检查 aimux port forward 环境…" : "aimux 未就绪，正在重新安装…";
  emitStatus({ state: "starting", detail });
  appendAimuxLog(`\n==== [${new Date().toISOString()}] ensure aimux (${reason}) ====\n`);
  try {
    const target = creds ? await fetchAimuxTarget(serverOrigin(), creds.jwt) : undefined;
    if (target && await getAimuxVersion() !== target) {
      // 安装前先停旧进程，避免 Windows 文件锁阻止版本切换。
      // Stop the old daemon before installation to release Windows file locks.
      await (supervisor ?? buildSupervisor())?.stop();
      supervisor = null;
      await stopAllPortForwards();
    }
    const r = await ensureAimux(
      (p: InstallProgress) => {
        if (p.phase === "venv") emitStatus({ state: "starting", detail: "创建 Python 虚拟环境…" });
        else if (p.phase === "install") emitStatus({ state: "starting", detail: `下载并安装 aimux… ${p.detail ?? ""}` });
      },
      (data: string) => appendAimuxLog(data),
      target,
    );
    return r.ok ? { ok: true } : { ok: false, error: r.error || "aimux 安装失败" };
  } finally {
    installing = false;
  }
}

async function startAimuxPortForward(remotePortValue: unknown): Promise<{ ok: boolean; url?: string; localPort?: number; remotePort?: number; reused?: boolean; error?: string }> {
  if (!creds) return { ok: false, error: "未登录" };
  const remotePort = normalizePort(remotePortValue);
  if (!remotePort) return { ok: false, error: "项目端口必须是 1-65535 的整数" };

  const existing = portForwards.get(remotePort);
  if (existing && isPortForwardAlive(existing)) {
    return { ok: true, url: localPortUrl(existing.localPort), localPort: existing.localPort, remotePort, reused: true };
  }
  if (existing) portForwards.delete(remotePort);

  const ready = await ensureAimuxWithStatus("port-forward");
  if (!ready.ok) return ready;

  const localPort = await findFreeLocalPort();
  const exe = aimuxExe();
  const bridgeUrl = `${serverOrigin()}/aimux_bridge`;
  const args = [
    "port", "forward", bridgeUrl,
    "--local-host", "127.0.0.1",
    "--local-port", String(localPort),
    "--remote-host", "127.0.0.1",
    "--remote-port", String(remotePort),
    "--token", creds.jwt,
  ];
  appendAimuxLog(`\n==== [${new Date().toISOString()}] spawn port forward local=${localPort} remote=${remotePort} ====\n`);
  const child = spawn(exe, args, { windowsHide: true });
  const entry: PortForwardEntry = { remotePort, localPort, child };
  portForwards.set(remotePort, entry);

  const handle = (b: Buffer) => {
    appendAimuxLog(b);
    for (const line of b.toString("utf8").split(/[\r\n]+/)) {
      const t = line.trim();
      if (t) appendLog(`[port ${remotePort}] ${t}`);
    }
  };
  child.stdout?.on("data", handle);
  child.stderr?.on("data", handle);
  child.on("exit", (code) => {
    appendAimuxLog(`\n---- [${new Date().toISOString()}] port forward remote=${remotePort} exited code=${code} ----\n`);
    const current = portForwards.get(remotePort);
    if (current?.child === child) portForwards.delete(remotePort);
  });
  child.on("error", (err) => {
    appendAimuxLine(`[aimux port-forward] spawn failed remote=${remotePort}: ${err.message}`);
  });

  try {
    await waitForTcpPort(localPort);
  } catch (e) {
    portForwards.delete(remotePort);
    try { child.kill(); } catch { /* ignore */ }
    return { ok: false, error: (e as Error).message || "aimux port forward 启动失败" };
  }

  appendAimuxLine(`[aimux port-forward] ready remote=${remotePort} local=${localPort}`);
  return { ok: true, url: localPortUrl(localPort), localPort, remotePort, reused: false };
}

async function stopAllPortForwards(): Promise<void> {
  const entries = [...portForwards.values()];
  portForwards.clear();
  await Promise.all(entries.map((entry) => new Promise<void>((resolveDone) => {
    const child = entry.child;
    if (!child.pid || child.exitCode !== null || child.killed) {
      resolveDone();
      return;
    }
    child.once("exit", () => resolveDone());
    try { child.kill(); } catch { resolveDone(); }
    setTimeout(resolveDone, 1500).unref?.();
  })));
}

// ——— 登录成功后：装 aimux → 反连 → 加载用户主页 ———
function bootLog(message: string): void {
  appendAimuxLog(`[${new Date().toISOString()}] [boot] ${message}\n`);
}

/** 用隐藏窗口把 JWT 注入服务器 origin 的 localStorage['cc-token']，让 web UI 免二次登录。
 *  web UI 的 api() 从 cc-token 取 token 发 Bearer，App.tsx 启动若有 token 就调 /api/auth/me 自动登录。
 *
 *  注入目标故意选同源的公开 JSON 接口 (/api/auth/branding)，而不是 SPA 首页：
 *  首页会带着 localStorage 里的旧 token 立刻请求 /api/auth/me，旧 token 过期时 401 会把刚写入的
 *  cc-token 再删掉并跳转，注入被竞态覆盖（2026-12-30 “两次登录”的根因）。
 *  在无脚本的 JSON 文档上写入并回读校验，确保 tab 打开前 token 已写入 localStorage。 */
async function seedWebAuth(origin: string, jwt: string): Promise<void> {
  const base = origin.replace(/\/+$/, "");
  const target = `${base}/api/auth/branding`;
  const seed = new BrowserWindow({
    show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  const expected = JSON.stringify(jwt);
  const writeCode = `(() => { try { localStorage.setItem('cc-token', ${expected}); return localStorage.getItem('cc-token') === ${expected} ? 'OK' : 'MISMATCH'; } catch (e) { return 'ERR:' + e; } })()`;
  let attempts = 0;
  await new Promise<void>((resolve) => {
    let done = false;
    let retryTimer: NodeJS.Timeout | null = null;
    const finish = (why: string) => {
      if (done) return;
      done = true;
      if (retryTimer) clearTimeout(retryTimer);
      bootLog(`seedWebAuth done (${why}) attempts=${attempts}`);
      try { seed.destroy(); } catch { /* ignore */ }
      resolve();
    };
    const attempt = async (trigger: string) => {
      if (done) return;
      attempts += 1;
      const url = seed.webContents.getURL();
      if (!url.startsWith(base)) {
        bootLog(`seedWebAuth skip trigger=${trigger} url=${url}`);
        if (attempts < 6) retryTimer = setTimeout(() => void attempt("retry"), 400);
        else finish("wrong-url");
        return;
      }
      try {
        const result = await seed.webContents.executeJavaScript(writeCode);
        bootLog(`seedWebAuth write trigger=${trigger} attempt=${attempts} result=${String(result)}`);
        if (result === "OK") { finish("verified"); return; }
      } catch (e) {
        bootLog(`seedWebAuth execute failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (attempts < 6) retryTimer = setTimeout(() => void attempt("retry"), 400);
      else finish("gave-up");
    };
    seed.webContents.on("did-fail-load", (_e, code, desc, url) => bootLog(`seedWebAuth did-fail-load code=${code} ${desc} url=${url}`));
    seed.webContents.once("did-finish-load", () => { void attempt("did-finish-load"); });
    seed.loadURL(target).catch((e) => { bootLog(`seedWebAuth loadURL error: ${e instanceof Error ? e.message : String(e)}`); finish("load-error"); });
    setTimeout(() => finish("timeout"), 10000);
  });
}

/** 装 aimux（幂等）→ 反向连接。供 bootDesktop(启动) 与 applyAimuxEnabled(开启) 共用。
 *  安装期间若用户关闭开关，装完也不连（末尾按 aimuxEnabled 复核）。 */
async function startAimuxConnection(): Promise<void> {
  if (!creds || installing || updatingAimux || supervisor) return;
  const connectingCreds = creds;
  const ready = await ensureAimuxWithStatus("connect");
  if (creds !== connectingCreds) return;
  if (!ready.ok) { emitStatus({ state: "failed", detail: ready.error }); return; }
  if (!aimuxEnabled || !creds) return;
  if (process.platform === "win32" && windowsElevated()) {
    // 管理员进程启动时重启遗留的 aimux 守护进程，让子进程继承管理员令牌。
    // Restart any lingering daemon when running elevated so children inherit the admin token.
    try {
      await buildSupervisor()?.stop(true);
    } catch (e) {
      bootLog(`elevated boot stop old aimux failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  supervisor = buildSupervisor();
  await supervisor?.start();
}

async function bootDesktop(): Promise<void> {
  if (!mainWindow || !creds) return;
  const server = serverOrigin();
  bootLog(`bootDesktop server=${server} user=${creds.username} aimuxEnabled=${aimuxEnabled}`);

  if (aimuxEnabled) {
    await startAimuxConnection();
    emitStatus({ state: lastStatus.state, detail: "正在登录工作台…" });
  } else {
    // 用户已关闭 aimux 反连：不装不连，直接进工作台。徽标显示"已关闭"。
    emitStatus({ state: "disabled", detail: "aimux 连接已关闭（可在 aimux 状态面板开启）" });
    appendAimuxLog(`\n==== [${new Date().toISOString()}] aimux disabled by user, skip reverse connect ====\n`);
  }

  await seedWebAuth(server, creds.jwt);
  bootLog("seedWebAuth finished, restoring tabs");
  // 多 tab（实验版 0.0.12）：mainWindow.webContents 降级为空白容器，TabManager 接管所有页面。
  // 每个用户页面 = contentView 的子 WebContentsView，独立 webContents 状态隔离；
  // restore() 有 lastTabs 则恢复上次 tab 列表，否则建一个用户主页 tab。
  ensureTabManager();
  void mainWindow.loadURL(ABOUT_BLANK);
  tabManager!.restore();
  if (pendingOpenPath) {
    const requested = pendingOpenPath;
    pendingOpenPath = null;
    void openRequestedPath(requested);
  }
}

/** 退出前持久化当前 tab 列表（多 tab 版 0.0.12，取代单页 persistLastRoute）。 */
function persistTabs(): void {
  tabManager?.persist();
}

// ——— 菜单动作（与 IPC 共用同一份实现）———
function runSyncReload(): void {
  // 多 tab：刷新当前激活 tab（而非 mainWindow 容器）。
  tabManager?.reloadActive();
  // aimux 开关开着但未就绪时, 借“同步最新代码”之机后台重装恢复 (用户期望此按钮也能修好坏掉的 aimux)。
  // 不阻塞 reload: 后台跑, 装完自动 start supervisor, 状态经 emitStatus 推给刷新后的页面。
  if (aimuxEnabled && creds && !fs.existsSync(aimuxExe())) {
    void ensureAimuxWithStatus("sync-reload").then(async (ready) => {
      if (!ready.ok || !aimuxEnabled || !creds) return;
      await supervisor?.stop();
      supervisor = buildSupervisor();
      await supervisor?.start();
    });
  }
}

// 切换到相邻 tab（offset=1 下一个，-1 上一个，循环）。供菜单 Cmd+Tab / Cmd+Shift+Tab。
function switchTabOffset(offset: number): void {
  if (!tabManager) return;
  const tabs = tabManager.getTabs();
  const active = tabManager.getActiveTabId();
  if (tabs.length < 2 || !active) return;
  const idx = tabs.findIndex((t) => t.id === active);
  if (idx < 0) return;
  const next = (idx + offset + tabs.length) % tabs.length;
  tabManager.switchTab(tabs[next].id);
}

async function runUpdateAimux(): Promise<{ ok: boolean; version?: string; error?: string }> {
  if (installing) return { ok: false, error: "正在安装中，请稍候" };
  if (updatingAimux) return { ok: false, error: "正在更新中，请稍候" };
  updatingAimux = true;
  // 1) 先断开现有连接 (停 supervisor + 反连子进程), 释放 venv 文件锁, 避免 pip 升级时 aimux 还在跑.
  try {
    emitStatus({ state: "starting", detail: "断开现有连接, 准备更新 aimux…" });
    await supervisor?.stop();
    supervisor = null;
    await stopAllPortForwards();
    // 2) 升级: pip 实时输出 -> appendAimuxLog (aimux.log 持久化) + appendLog (状态面板环形缓冲) + emitStatus (徽标显示当前阶段).
    emitStatus({ state: "starting", detail: "正在更新 aimux…" });
    appendAimuxLog(`\n==== [${new Date().toISOString()}] manual upgrade aimux ====\n`);
    const r = await upgradeAimux(
      (p) => {
        if (p.detail) {
          appendLog(p.detail);
          emitStatus({ state: "starting", detail: p.detail });
        }
      },
      (data: string) => appendAimuxLog(data),
    );
    if (!r.ok) {
      emitStatus({ state: "failed", detail: r.error });
      return { ok: false, error: r.error };
    }
    // 3) 升级成功. 开关开着才重连；关着则只升级不连。
    if (aimuxEnabled && creds) {
      emitStatus({ state: "starting", detail: `aimux ${r.version} 已就绪, 正在反向连接…` });
      supervisor = buildSupervisor();
      await supervisor?.start();
    } else {
      emitStatus({ state: "disabled", detail: `aimux ${r.version} 已更新（连接已关闭）` });
    }
    return { ok: true, version: r.version };
  } finally {
    updatingAimux = false;
  }
}

async function runLogout(): Promise<void> {
  await stopAllPortForwards();
  await supervisor?.stop();
  supervisor = null;
  // 多 tab：销毁所有 tab view + TabManager，回到登录页。
  tabManager?.destroyAll();
  tabManager = null;
  clearCreds();
  creds = null;
  // serverUrl 不清除，保留给登录页预填（URL 本身不是敏感信息）
  mainWindow?.loadFile(join(currentDir, "../renderer/index.html"));
}

/** 切换 aimux 反连开关并即时生效：关=停 supervisor+反连子进程；开=装+连（未登录则等下次 boot）。 */
async function applyAimuxEnabled(enabled: boolean): Promise<void> {
  aimuxEnabled = enabled;
  setAimuxEnabled(enabled);
  if (!enabled) {
    await supervisor?.stop();
    supervisor = null;
    emitStatus({ state: "disabled", detail: "aimux 连接已关闭" });
    appendAimuxLog(`\n==== [${new Date().toISOString()}] aimux disabled by user ====\n`);
  } else if (creds && mainWindow) {
    if (installing) {
      // 正在安装：装完会按 aimuxEnabled 自动连接，这里只提示
      emitStatus({ state: "starting", detail: "aimux 安装中，完成后将自动连接…" });
    } else {
      await startAimuxConnection();
    }
  }
  updateMenuChecked();
}

/** 把菜单里 "允许 aimux 反向连接" checkbox 同步到当前 aimuxEnabled（状态面板切换后调用）。 */
function updateMenuChecked(): void {
  const menu = Menu.getApplicationMenu();
  if (!menu) return;
  for (const top of menu.items) {
    const sub = top.submenu;
    if (!sub) continue;
    for (const it of sub.items) {
      if (it.label === "允许 aimux 反向连接") { it.checked = aimuxEnabled; return; }
    }
  }
}

// ——— 窗口 ———
function createWindow(): void {
  // 应用图标：打包后从 extraResources 读 (process.resourcesPath/icon.png)，dev 时读源 build/icon.png。
  // Windows/Linux 任务栏 + 窗口图标用它；macOS 走 .app 内 icns (构建期由 build/icon.png 自动生成)。
  const appIconPath = app.isPackaged
    ? join(process.resourcesPath, "icon.png")
    : join(currentDir, "../../build/icon.png");
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 960,
    minWidth: 1040,
    minHeight: 760,
    show: false,
    backgroundColor: "#ffffff",
    title: "Mobius Desktop",
    icon: appIconPath,
    // 统一走“无原生标题栏”框架，让远程 mobius 顶栏充当标题栏。
    //   Win/Linux: titleBarStyle:"hidden" 隐藏原生标题栏 (保留原生 resize 边, 可拖边改尺寸)。
    //   macOS: 此前 hiddenInset 保留原生交通灯 + 顶部原生拖拽条, 与前端自绘按钮/IPC 拖窗的布局冲突,
    //          顶部拖拽条迟迟无法对齐修复。现改 frame:false 彻底移除原生框架 (含交通灯 + 原生拖拽条),
    //          让 mac 完全采用 Win 的标题栏渲染方式 (前端自绘 WindowControls + window:* IPC 拖窗),
    //          隐藏 macOS 特征。mac frameless 窗口仍保留原生阴影/圆角/边缘 resize。
    ...(isMac ? { frame: false } : { titleBarStyle: "hidden" }),
    // 不用 titleBarOverlay: 此环境 (未签名 exe + 高 DPI 缩放) 下原生窗口按钮符号不渲染 (只剩背景色块)。
    // 改由前端自绘窗口按钮 (WindowControls) + window:* IPC 控制, 主题自适应可靠。三平台统一自绘。
    // 隐藏菜单条 (Windows/Linux 按 Alt 唤出, macOS 系统菜单栏不受影响); 快捷键与功能全保留。
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(currentDir, "../preload/index.mjs"),
      contextIsolation: true,
      nodeIntegration: false,
      // sandbox:false 是必须的：preload 是 ESM(.mjs)，Electron 沙箱下 ESM preload 不会执行
      // → contextBridge 不注入 → window.desktop 为 undefined（登录报 "reading 'login'"）。
      // contextIsolation:true + nodeIntegration:false 已保证页面拿不到 Node，安全边界不变。
      sandbox: false,
      webSecurity: true,
    },
  });

  mainWindow.once("ready-to-show", () => mainWindow?.show());

  // mainWindow.webContents 是空白容器（多 tab 0.0.12）：不加载用户页面，故不再挂
  // setWindowOpenHandler / will-navigate / F12。这些改为挂到每个 tab view（见 TabManager.attachHandlers）。

  // 最大化状态变化推给前端 (自绘窗口按钮在 最大化↔还原 图标间切换)
  mainWindow.on("maximize", () => broadcast("window:maximize-changed", true));
  mainWindow.on("unmaximize", () => broadcast("window:maximize-changed", false));

  // 缩放约束：拖拽时强制 width >= height（不锁 aspectRatio，仅维持不等式 w ≥ h）。
  // will-resize 在用户手动拖拽改尺寸前触发；setBounds 不会触发本事件，故无递归。
  // minWidth:1040 / minHeight:760 保持不变（width=1040 时 height 同步为 1040 仍 ≥760，无冲突）；
  // 最大化/还原不经过 will-resize，行为不受影响。同一份代码三平台统一处理。
  mainWindow.on("will-resize", (event, newBounds) => {
    if (newBounds.width < newBounds.height) {
      event.preventDefault();
      // 把 height 同步为 width，确保 w ≥ h（相等即满足）。
      mainWindow?.setBounds({ ...newBounds, height: newBounds.width });
    }
  });

  // 窗口尺寸变化时重布局所有 tab view（view 铺满客户区，需跟随 resize）。
  mainWindow.on("resize", () => tabManager?.relayout());

  // 窗口关闭时持久化当前 tab 列表：退出/关窗都会触发 close，覆盖 Mac(关窗不退出) 与 三平台退出。
  mainWindow.on("close", () => persistTabs());
  // 项目本地路径绑定已移至前端 ProjectPathBindGate（进入项目页时拉 project:bind-status 自行渲染弹窗）。
}

/*
 * Apply explicit GUI authorization using the same privilege policy as TUI.
 */
async function applyAimuxGuiMode(mode: GuiMode): Promise<void> {
  if (installing || updatingAimux) { buildMenu(); return; }
  await supervisor?.stop();
  supervisor = null;
  setAimuxGuiMode(mode);
  if (creds) { creds.identifier = defaultIdentifier(); saveCreds(creds); }
  buildMenu();
  if (aimuxEnabled) await startAimuxConnection();
}

function buildMenu(): void {
  const tpl: Electron.MenuItemConstructorOptions[] = [
    {
      label: "Mobius Desktop",
      submenu: [
        { label: "同步最新代码", accelerator: "CmdOrCtrl+Shift+R", click: () => runSyncReload() },
        { label: "更新 aimux", click: () => void runUpdateAimux() },
        { label: "aimux 状态面板", accelerator: "CmdOrCtrl+Shift+A", click: () => createStatusWindow() },
        {
          label: "允许 aimux 反向连接",
          type: "checkbox",
          checked: aimuxEnabled,
          click: (mi) => {
            if (installing || updatingAimux) { mi.checked = aimuxEnabled; return; } // 安装中不允许切换，还原勾选
            void applyAimuxEnabled(mi.checked);
          },
        },
        {
          label: "AIMUX 图形界面授权",
          submenu: [
            { label: "纯命令行（默认）", type: "radio", checked: getAimuxGuiMode() === "off", click: () => void applyAimuxGuiMode("off") },
            { label: "图形界面（低权限）", type: "radio", checked: getAimuxGuiMode() === "no-elevate", enabled: process.platform === "win32" && !windowsElevated(), click: () => void applyAimuxGuiMode("no-elevate") },
            { label: process.platform === "win32" && !windowsElevated() ? "图形界面（高权限，需以管理员启动）" : "图形界面（当前进程权限）", type: "radio", checked: getAimuxGuiMode() === "elevate", enabled: process.platform === "darwin" || (process.platform === "win32" && windowsElevated()), click: () => void applyAimuxGuiMode("elevate") },
          ],
        },
        { type: "separator" },
        { label: "切换账号 / 服务器", click: () => void runLogout() },
        { role: "quit", label: "退出" },
      ],
    },
    {
      label: "编辑",
      submenu: [
        { role: "undo", label: "撤销" },
        { role: "redo", label: "重做" },
        { type: "separator" },
        { role: "cut", label: "剪切" },
        { role: "copy", label: "复制" },
        { role: "paste", label: "粘贴" },
        { role: "selectAll", label: "全选" },
      ],
    },
    {
      label: "视图",
      submenu: [
        { label: "新建标签页", accelerator: "CmdOrCtrl+T", click: () => tabManager?.createTab(undefined, { activate: true }) },
        { label: "关闭标签页", accelerator: "CmdOrCtrl+W", click: () => { const id = tabManager?.getActiveTabId(); if (id) tabManager?.closeTab(id); } },
        { label: "下一个标签页", accelerator: "CmdOrCtrl+Tab", click: () => switchTabOffset(1) },
        { label: "上一个标签页", accelerator: "CmdOrCtrl+Shift+Tab", click: () => switchTabOffset(-1) },
        { type: "separator" },
        { role: "reload", label: "刷新" },
        { role: "forceReload", label: "强制刷新" },
        { role: "toggleDevTools", label: "开发者工具" },
        { type: "separator" },
        { role: "resetZoom", label: "重置缩放" },
        { role: "zoomIn", label: "放大" },
        { role: "zoomOut", label: "缩小" },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(tpl));
}

// ——— IPC ———
ipcMain.handle("auth:login", async (_e, c: { server: string; username: string; password: string }) => {
  const r = await doLogin(c.server, c.username, c.password);
  if ("error" in r) return { ok: false as const, error: r.error };
  creds = r;
  serverUrl = c.server.replace(/\/$/, "");
  saveCreds(creds);
  saveServerUrl(serverUrl);
  bootLog(`login ok user=${creds.username} server=${serverUrl} tokenLen=${creds.jwt?.length || 0}`);
  void bootDesktop();
  return { ok: true as const };
});
ipcMain.handle("auth:get-last-server", () => serverUrl || "");
ipcMain.handle("auth:directory-login", async (event) => {
  const loginUrl = pathToFileURL(join(currentDir, "../renderer/index.html")).href;
  const sender = event.sender;
  if (sender !== mainWindow?.webContents || event.senderFrame !== sender.mainFrame || event.senderFrame.url !== loginUrl || directoryLoginPending || creds) {
    return { ok: false, error: "无法开始登录" };
  }
  directoryLoginPending = true;
  let flow: Awaited<ReturnType<typeof startExternalLogin>> | undefined;
  let cancel = () => {};
  try {
    let receive!: (code: string | null) => void;
    const callback = new Promise<string | null>(resolve => { receive = resolve; });
    cancel = () => receive(null);
    sender.once("destroyed", cancel);
    flow = await startExternalLogin(null, false, receive, cancel);
    await shell.openExternal(flow.url);
    const code = await callback;
    if (!code) throw new Error("浏览器登录已超时或取消，请重试");
    const { server, serverId } = await resolveDirectoryLogin(code, flow.state, flow.verifier);
    const result = await exchangeExternalLogin(server, code, flow.state, flow.verifier, serverId);
    if (!result.user.username) throw new Error("登录响应缺少用户名，请在 NutshellAI 认证页重试");
    if (sender.isDestroyed() || sender.getURL() !== loginUrl || creds) throw new Error("登录已取消");
    creds = { username: result.user.username, password: "", jwt: result.token, user: result.user, identifier: defaultIdentifier(), nutshellAiOrigin: server };
    serverUrl = server;
    saveCreds(creds);
    saveServerUrl(server);
    bootLog(`directory login ok user=${creds.username} server=${server} tokenLen=${creds.jwt?.length || 0}`);
    void bootDesktop();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "NutshellAI 登录失败" };
  } finally {
    flow?.close();
    if (!sender.isDestroyed()) sender.removeListener("destroyed", cancel);
    directoryLoginPending = false;
  }
});
ipcMain.handle("auth:logout", () => {
  void runLogout();
  return { ok: true };
});
ipcMain.handle("desktop:boot-data", (): BootData =>
  gatherHostInfo({ aimuxIdentifier: creds?.identifier || "", serverOrigin: serverOrigin(), appVersion: app.getVersion() }),
);
// /welcome 欢迎向导"从上次结束处继续"用：返本机该账号上次退出页路径 (仅 /u/username 前缀内, 跨账号/跨域不存)。
// 无记录 (首次运行) 或未登录返 null -> 向导隐藏该项。
ipcMain.handle("desktop:get-last-route", () => {
  if (!creds) return null;
  const saved = getLastRoute(serverOrigin(), creds.username);
  if (!saved) return null;
  const homePath = `/u/${encodeURIComponent(creds.username)}`;
  return saved.startsWith(homePath) ? saved : null;
});
// ——— 多 tab（实验版 0.0.12）：前端 tab 栏经这些 IPC 订阅状态、发指令 ———
ipcMain.handle("tabs:get", () => tabManager?.getTabs() ?? []);
ipcMain.handle("tabs:get-active", () => tabManager?.getActiveTabId() ?? null);
ipcMain.handle("tabs:new", (_e, opts?: { url?: string }) => {
  if (!tabManager) return { ok: false as const, error: "未就绪" };
  tabManager.createTab(opts?.url, { activate: true });
  return { ok: true as const };
});
ipcMain.handle("tabs:close", (_e, id: string) => { tabManager?.closeTab(id); return { ok: true }; });
ipcMain.handle("tabs:switch", (_e, id: string) => { tabManager?.switchTab(id); return { ok: true }; });
ipcMain.handle("tabs:reorder", (_e, ids: string[]) => { tabManager?.reorderTabs(ids); return { ok: true }; });
ipcMain.handle("aimux:status", () => lastStatus);
ipcMain.handle("aimux:update", () => runUpdateAimux());
ipcMain.handle("app:sync-reload", () => {
  runSyncReload();
  return { ok: true };
});
ipcMain.handle("aimux:details", () => ({
  status: lastStatus,
  aimuxEnabled,
  identifier: creds?.identifier || "",
  serverOrigin: serverOrigin(),
  venvDir: venvDir(),
  aimuxExe: aimuxExe(),
  aimuxLogPath: aimuxLogPath(),
  hasBundledPython: hasBundledPython(),
  hostInfo: gatherHostInfo({ aimuxIdentifier: creds?.identifier || "", serverOrigin: serverOrigin(), appVersion: app.getVersion() }),
  logs: [...logBuffer],
}));
ipcMain.handle("aimux:version", () => getAimuxVersion());
ipcMain.handle("aimux:reconnect", async () => {
  if (!creds) return { ok: false, error: "未登录" };
  if (installing || updatingAimux) return { ok: false, error: "正在安装或更新 aimux，请稍候" };
  if (!aimuxEnabled) return { ok: false, error: "aimux 连接已关闭，请先开启开关" };
  // aimux/venv 未就绪 (首装失败 / venv 损坏 / 内置 python 坏): 先重装, 而非直接报 "未就绪" 卡死。
  if (!fs.existsSync(aimuxExe())) {
    const ready = await ensureAimuxWithStatus("reconnect");
    if (!ready.ok) return ready;
  }
  await supervisor?.stop();
  supervisor = buildSupervisor();
  if (!supervisor) return { ok: false, error: "aimux 未就绪，请稍后重试" };
  await supervisor.start();
  return { ok: true };
});
ipcMain.handle("aimux:port-forward", async (_e, opts: { remotePort?: number }) => {
  return startAimuxPortForward(opts?.remotePort);
});
ipcMain.handle("aimux:get-enabled", () => aimuxEnabled);
ipcMain.handle("aimux:set-enabled", async (_e, enabled: boolean) => {
  if (installing || updatingAimux) return { ok: false as const, error: "正在安装或更新 aimux，请稍候" };
  await applyAimuxEnabled(Boolean(enabled));
  return { ok: true as const, enabled: aimuxEnabled };
});
ipcMain.handle("app:open-status", () => {
  createStatusWindow();
  return { ok: true };
});
ipcMain.handle("app:open-devtools", () => {
  // 多 tab：打开激活 tab 的 devtools（而非 mainWindow 容器）。
  tabManager?.openDevTools();
  return { ok: true };
});
// 清除缓存 (远程前端 HTTP/SW 缓存, 保留登录态 cc-token): clearCache + 清 SW/Cache/Shader (不动 localstorage/cookies),
// 再 reloadIgnoringCache 让前端拉最新资源。供 /welcome「清除缓存」按钮调用。
ipcMain.handle("app:clear-cache", async () => {
  try {
    const ses = mainWindow?.webContents.session || session.defaultSession;
    await ses.clearCache().catch(() => {});
    await ses.clearStorageData({ storages: ["serviceworkers", "cachestorage", "shadercache"] }).catch(() => {});
  } catch { /* 忽略, 仍尝试刷新 */ }
  // 多 tab：刷新激活 tab（所有 tab 共享 defaultSession，清缓存对所有 tab 生效）。
  tabManager?.reloadActive();
  return { ok: true };
});
// 前端切主题后上报标题栏覆盖层: 透明背景透出顶栏主题色 + 当前 --text-primary 作窗口按钮图标色。
// macOS 用原生交通灯, 无 overlay, 直接忽略。
ipcMain.handle("desktop:set-title-bar-overlay", (_e, opts: { color?: string; symbolColor?: string; height?: number }) => {
  if (isMac) return { ok: true };
  try { mainWindow?.setTitleBarOverlay(opts); } catch { /* 窗口未就绪 */ }
  return { ok: true };
});
// 窗口控制 (前端自绘按钮调用; titleBarOverlay 原生按钮符号在此环境不渲染, 故自绘)
ipcMain.handle("window:minimize", () => { mainWindow?.minimize(); return { ok: true }; });
ipcMain.handle("window:zoom-in", (event) => {
  const zoomFactor = changeWebContentsZoom(event.sender, 0.1);
  return { ok: true, zoomFactor };
});
ipcMain.handle("window:zoom-out", (event) => {
  const zoomFactor = changeWebContentsZoom(event.sender, -0.1);
  return { ok: true, zoomFactor };
});
ipcMain.handle("window:toggle-maximize", () => {
  if (!mainWindow) return { ok: true, maximized: false };
  if (mainWindow.isMaximized()) { mainWindow.unmaximize(); return { ok: true, maximized: false }; }
  mainWindow.maximize(); return { ok: true, maximized: true };
});
ipcMain.handle("window:close", () => { mainWindow?.close(); return { ok: true }; });
ipcMain.handle("window:is-maximized", () => !!mainWindow?.isMaximized());
ipcMain.handle("window:start-drag", () => {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return { ok: false };
  // 不再短路 macOS: mac 已改 frame:false (无原生拖拽条), 与 Win/Linux 一样走 IPC 拖窗。
  stopWindowDrag();

  const startCursor = screen.getCursorScreenPoint();
  if (win.isMaximized()) {
    const maximizedBounds = win.getBounds();
    const xRatio = maximizedBounds.width > 0
      ? Math.max(0, Math.min(1, (startCursor.x - maximizedBounds.x) / maximizedBounds.width))
      : 0.5;
    win.unmaximize();
    const restored = win.getBounds();
    win.setPosition(
      Math.round(startCursor.x - restored.width * xRatio),
      Math.round(startCursor.y - 18),
      false,
    );
  }

  const dragCursor = screen.getCursorScreenPoint();
  const startBounds = win.getBounds();
  let lastX = startBounds.x;
  let lastY = startBounds.y;
  windowDragTimer = setInterval(() => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      stopWindowDrag();
      return;
    }
    const p = screen.getCursorScreenPoint();
    const x = Math.round(startBounds.x + p.x - dragCursor.x);
    const y = Math.round(startBounds.y + p.y - dragCursor.y);
    if (x === lastX && y === lastY) return;
    lastX = x;
    lastY = y;
    mainWindow.setPosition(x, y, false);
  }, 16);
  return { ok: true };
});
ipcMain.handle("window:end-drag", () => { stopWindowDrag(); return { ok: true }; });
// ——— 项目本地路径绑定 ———
ipcMain.handle("project:pick-directory", async () => {
  if (!mainWindow) return null;
  const result = await dialog.showOpenDialog(mainWindow, { properties: ["openDirectory"] });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});
ipcMain.handle("project:confirm-path", async (_e, projectId: string, pathRaw: string) => {
  if (!mainWindow || !creds) return { ok: false, error: "未登录" };
  const p = String(pathRaw || "").trim();
  if (!p) return { ok: false, error: "路径不能为空" };
  try {
    if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true });
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  setProjectLocalPath(serverOrigin(), projectId, p);
  // Keep Electron and TUI on the same cwd -> project protocol.  The old
  // userData mapping remains as a machine/server-local cache for compatibility.
  bindSharedProjectPath(p, projectId);
  return { ok: true, path: p };
});
// 进入项目页时前端拉取：已绑则(必要时补建目录)返回 bound:true；未绑返回默认路径供弹窗预填。
ipcMain.handle("project:bind-status", async (_e, projectId: string) => {
  if (!creds) return null;
  const server = serverOrigin();
  const machineInfo = `${os.hostname()} · ${process.platform}`;
  const saved = getProjectLocalPath(server, projectId);
  if (saved) {
    if (!fs.existsSync(saved)) {
      try { fs.mkdirSync(saved, { recursive: true }); } catch { /* 前端会提示用户 */ }
    }
    return { bound: true, path: saved, machineInfo };
  }
  const projectName = await fetchProjectName(server, projectId);
  const defaultPath = join(app.getPath("home"), "MobiusOS", sanitizeName(projectName));
  return { bound: false, path: null, defaultPath, projectName, machineInfo };
});
ipcMain.handle("desktop:machine-info", () => `${os.hostname()} · ${process.platform}`);
// 读/写 project 的本机路径与工作模式偏好 (新建 Session 第1步 PC 任务模式区块用)
ipcMain.handle("project:get-path", (_e, projectId: string) => getProjectLocalPath(serverOrigin(), projectId));
ipcMain.handle("project:git-status", (_e, projectId: string) => {
  const saved = getProjectLocalPath(serverOrigin(), projectId);
  if (!saved) return { available: false, reason: "未绑定本机工作路径" };
  const root = resolve(saved);
  try {
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
      return { available: false, path: root, reason: "本机工作路径不可用" };
    }
    const top = spawnSync("git", ["-C", root, "rev-parse", "--show-toplevel"], { encoding: "utf8", timeout: 8000 });
    if (top.status !== 0) return { available: false, path: root, reason: "本机路径不是 Git 仓库" };
    const repoPath = String(top.stdout || "").trim() || root;
    const branch = spawnSync("git", ["-C", repoPath, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8", timeout: 8000 });
    const head = spawnSync("git", ["-C", repoPath, "rev-parse", "--short", "HEAD"], { encoding: "utf8", timeout: 8000 });
    const status = spawnSync("git", ["-C", repoPath, "status", "--porcelain=v1"], { encoding: "utf8", timeout: 8000 });
    const dirtyCount = String(status.stdout || "").split(/\r?\n/).filter(Boolean).length;
    return {
      available: true,
      path: repoPath,
      branch: String(branch.stdout || "").trim() || null,
      head: String(head.stdout || "").trim() || null,
      dirty: dirtyCount > 0,
      dirty_count: dirtyCount,
    };
  } catch (e) {
    return { available: false, path: root, reason: (e as Error).message || "读取本机 Git 状态失败" };
  }
});
ipcMain.handle("project:get-work-mode", (_e, projectId: string) => getProjectWorkMode(serverOrigin(), projectId));
ipcMain.handle("project:set-work-mode", (_e, projectId: string, mode: string) => {
  setProjectWorkMode(serverOrigin(), projectId, String(mode || "dual"));
  return { ok: true };
});

const LOCAL_FILE_READ_MAX_BYTES = 1.5 * 1024 * 1024;
const LOCAL_FILE_WRITE_MAX_BYTES = 5 * 1024 * 1024;

ipcMain.handle("project:list-local-files", (_e, projectId: string, rawPath: string = "/") => {
  const resolved = resolveLocalProjectPath(projectId, rawPath);
  if ("error" in resolved) return { ok: false, error: resolved.error };
  const { root, absPath, relPath } = resolved;
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isDirectory()) return { ok: false, error: "Not a directory" };
    const entries = fs.readdirSync(absPath, { withFileTypes: true })
      .filter((entry) => entry.name !== "node_modules" && entry.name !== ".git")
      .map((entry) => {
        const full = join(absPath, entry.name);
        let st: fs.Stats;
        try { st = fs.statSync(full); } catch { return null; }
        return {
          name: entry.name,
          type: entry.isDirectory() ? "dir" : "file",
          size: entry.isFile() ? st.size : null,
          modified: st.mtime,
          abs_path: full,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .sort((a, b) => a.type !== b.type ? (a.type === "dir" ? -1 : 1) : a.name.localeCompare(b.name));
    return { ok: true, bind_path: root, path: relPath, entries };
  } catch (e) {
    return { ok: false, error: (e as Error).message || "Read failed" };
  }
});

ipcMain.handle("project:read-local-file", (_e, projectId: string, rawPath: string = "/") => {
  const resolved = resolveLocalProjectPath(projectId, rawPath);
  if ("error" in resolved) return { ok: false, error: resolved.error };
  const { absPath, relPath } = resolved;
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) return { ok: false, error: "Not a file" };
    const buf = fs.readFileSync(absPath);
    if (buf.indexOf(0) !== -1) {
      return { ok: true, path: relPath, name: basename(absPath), abs_path: absPath, size: buf.length, content: "", truncated: false, binary: true };
    }
    const truncated = buf.length > LOCAL_FILE_READ_MAX_BYTES;
    const content = (truncated ? buf.subarray(0, LOCAL_FILE_READ_MAX_BYTES) : buf).toString("utf8");
    return { ok: true, path: relPath, name: basename(absPath), abs_path: absPath, size: buf.length, content, truncated, binary: false };
  } catch (e) {
    return { ok: false, error: (e as Error).message || "Read failed" };
  }
});

ipcMain.handle("project:write-local-file", (_e, projectId: string, rawPath: string = "/", content: string = "") => {
  const resolved = resolveLocalProjectPath(projectId, rawPath);
  if ("error" in resolved) return { ok: false, error: resolved.error };
  const { absPath, relPath } = resolved;
  if (typeof content !== "string") return { ok: false, error: "content 必须是字符串" };
  const byteLen = Buffer.byteLength(content, "utf8");
  if (byteLen > LOCAL_FILE_WRITE_MAX_BYTES) return { ok: false, error: `文件过大 (${byteLen} 字节)，超过 ${LOCAL_FILE_WRITE_MAX_BYTES} 上限` };
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) return { ok: false, error: "Not a file" };
    fs.writeFileSync(absPath, content, "utf8");
    return { ok: true, path: relPath, name: basename(absPath), abs_path: absPath, size: byteLen, saved: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message || "Write failed" };
  }
});

// —— 原生文件编辑器右键菜单: 本机下载 / 复制 / 重命名 (设计文档 §8, §13) ——
// 主进程对所有 renderer 传入路径重新校验 (resolveLocalProjectPath + lstat + 符号链接),
// renderer 的禁用态只用于体验, 不构成安全边界。错误统一带 code。
// 把 FileOpError 归一成 { ok, error, code } 返回, 与既有本机文件 IPC 形状一致 (额外加 code)。
function localFileOpError(e: unknown): { ok: false; error: string; code: string } {
  if (e instanceof FileOpError) return { ok: false, error: e.message, code: e.code };
  return { ok: false, error: (e as Error)?.message || "操作失败", code: "UNKNOWN" };
}

// 本机"下载"= 另存为: 校验源是普通文件 (拒绝符号链接) -> 系统保存对话框 -> 异步 copyFile (libuv 流式, 不进内存)。
ipcMain.handle("project:download-local-file", async (_e, projectId: string, rawPath: string = "/") => {
  const resolved = resolveLocalProjectPath(projectId, rawPath);
  if ("error" in resolved) return { ok: false, error: resolved.error, code: "OUTSIDE_ROOT" };
  const { absPath } = resolved;
  try {
    let lst: fs.Stats;
    try {
      lst = await fs.promises.lstat(absPath);
    } catch {
      return { ok: false, error: "文件不存在", code: "NOT_FOUND" };
    }
    if (lst.isSymbolicLink()) return { ok: false, error: "不支持下载符号链接", code: "SYMLINK_UNSUPPORTED" };
    if (!lst.isFile()) return { ok: false, error: "只能下载文件，目录打包下载暂不支持", code: "INVALID_NAME" };
    const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
    const saveResult = win
      ? await dialog.showSaveDialog(win, { defaultPath: basename(absPath) })
      : await dialog.showSaveDialog({ defaultPath: basename(absPath) });
    if (saveResult.canceled || !saveResult.filePath) return { ok: false, error: "已取消", code: "CANCELLED" };
    // copyFile 由 libuv 流式拷贝, 不把整文件读入 JS 堆。
    await fs.promises.copyFile(absPath, saveResult.filePath);
    return { ok: true, savedTo: saveResult.filePath };
  } catch (e) {
    return localFileOpError(e);
  }
});

// 本机复制: 源/目标均 resolveLocalProjectPath + lstat + 中间目录符号链接校验;
// 拒绝目录复制到自身/子目录; 同名返回 CONFLICT; 目录异步递归复制带上限。
ipcMain.handle("project:copy-local-entry", async (_e, projectId: string, sourcePath: string, targetDir: string) => {
  const src = resolveLocalProjectPath(projectId, sourcePath);
  if ("error" in src) return { ok: false, error: src.error, code: "OUTSIDE_ROOT" };
  const tgt = resolveLocalProjectPath(projectId, targetDir);
  if ("error" in tgt) return { ok: false, error: tgt.error, code: "OUTSIDE_ROOT" };
  const { absPath: srcAbs, root } = src;
  const { absPath: tgtAbs, relPath: tgtRel } = tgt;
  try {
    let srcLst: fs.Stats;
    try {
      srcLst = await fs.promises.lstat(srcAbs);
    } catch {
      return { ok: false, error: "源文件不存在", code: "NOT_FOUND" };
    }
    if (srcLst.isSymbolicLink()) return { ok: false, error: "不支持操作符号链接", code: "SYMLINK_UNSUPPORTED" };
    let tgtLst: fs.Stats;
    try {
      tgtLst = await fs.promises.lstat(tgtAbs);
    } catch {
      return { ok: false, error: "目标目录不存在", code: "NOT_FOUND" };
    }
    if (tgtLst.isSymbolicLink()) return { ok: false, error: "不支持操作符号链接", code: "SYMLINK_UNSUPPORTED" };
    if (!tgtLst.isDirectory()) return { ok: false, error: "目标必须是目录", code: "INVALID_NAME" };
    await assertNoSymlink(root, srcAbs);
    await assertNoSymlink(root, tgtAbs);
    try {
      await fs.promises.access(tgtAbs, fs.constants.W_OK);
    } catch {
      return { ok: false, error: "目标目录只读或无写权限", code: "READ_ONLY" };
    }
    if (srcLst.isDirectory() && isDirEqualOrChild(srcAbs, tgtAbs)) {
      return { ok: false, error: "不能将目录复制到自身或其子目录", code: "CONFLICT" };
    }
    const baseName = basename(srcAbs);
    const dstAbs = join(tgtAbs, baseName);
    try {
      await fs.promises.lstat(dstAbs);
      return { ok: false, error: "目标目录已存在同名文件或目录", code: "CONFLICT" };
    } catch {
      /* 目标不存在, 继续 */
    }
    await copyEntryRecursive(srcAbs, dstAbs);
    return { ok: true, path: (tgtRel === "/" ? "" : tgtRel) + "/" + baseName, type: srcLst.isDirectory() ? "dir" : "file" };
  } catch (e) {
    return localFileOpError(e);
  }
});

// 本机重命名: 校验 newName (单段, 无分隔符) -> 拒绝根目录 -> 符号链接 -> 同名 CONFLICT -> 父目录 W_OK -> rename。
ipcMain.handle("project:rename-local-entry", async (_e, projectId: string, rawPath: string, newNameRaw: string) => {
  const resolved = resolveLocalProjectPath(projectId, rawPath);
  if ("error" in resolved) return { ok: false, error: resolved.error, code: "OUTSIDE_ROOT" };
  const { root, relPath, absPath } = resolved;
  if (absPath === root) return { ok: false, error: "不能重命名项目根目录", code: "INVALID_NAME" };
  let newName: string;
  try {
    newName = validateNewName(newNameRaw);
  } catch (e) {
    return localFileOpError(e);
  }
  try {
    let srcLst: fs.Stats;
    try {
      srcLst = await fs.promises.lstat(absPath);
    } catch {
      return { ok: false, error: "文件不存在", code: "NOT_FOUND" };
    }
    if (srcLst.isSymbolicLink()) return { ok: false, error: "不支持操作符号链接", code: "SYMLINK_UNSUPPORTED" };
    await assertNoSymlink(root, absPath);
    const parentAbs = dirname(absPath);
    const newAbs = join(parentAbs, newName);
    if (newAbs !== root && !newAbs.startsWith(root + sep)) {
      return { ok: false, error: "新路径越出项目根目录", code: "OUTSIDE_ROOT" };
    }
    try {
      await fs.promises.lstat(newAbs);
      return { ok: false, error: "已存在同名文件或目录", code: "CONFLICT" };
    } catch {
      /* 不存在, 继续 */
    }
    try {
      await fs.promises.access(parentAbs, fs.constants.W_OK);
    } catch {
      return { ok: false, error: "目录只读或无写权限", code: "READ_ONLY" };
    }
    await fs.promises.rename(absPath, newAbs);
    const newRel = "/" + relative(root, newAbs).replace(/\\/g, "/");
    return { ok: true, oldPath: relPath, path: newRel, name: newName };
  } catch (e) {
    return localFileOpError(e);
  }
});

// 本机移动: 源/目标 resolve + lstat + 中间目录符号链接校验; 拒绝目录移到自身/子目录;
// 已在目标目录空操作; 同名 CONFLICT; 跨目录 fs.rename 即移动 (同卷原子)。
ipcMain.handle("project:move-local-entry", async (_e, projectId: string, sourcePath: string, targetDir: string) => {
  const src = resolveLocalProjectPath(projectId, sourcePath);
  if ("error" in src) return { ok: false, error: src.error, code: "OUTSIDE_ROOT" };
  const tgt = resolveLocalProjectPath(projectId, targetDir);
  if ("error" in tgt) return { ok: false, error: tgt.error, code: "OUTSIDE_ROOT" };
  const { absPath: srcAbs, relPath: srcRel, root } = src;
  const { absPath: tgtAbs, relPath: tgtRel } = tgt;
  if (srcAbs === root) return { ok: false, error: "不能移动项目根目录", code: "INVALID_NAME" };
  try {
    let srcLst: fs.Stats;
    try {
      srcLst = await fs.promises.lstat(srcAbs);
    } catch {
      return { ok: false, error: "源文件不存在", code: "NOT_FOUND" };
    }
    if (srcLst.isSymbolicLink()) return { ok: false, error: "不支持操作符号链接", code: "SYMLINK_UNSUPPORTED" };
    let tgtLst: fs.Stats;
    try {
      tgtLst = await fs.promises.lstat(tgtAbs);
    } catch {
      return { ok: false, error: "目标目录不存在", code: "NOT_FOUND" };
    }
    if (tgtLst.isSymbolicLink()) return { ok: false, error: "不支持操作符号链接", code: "SYMLINK_UNSUPPORTED" };
    if (!tgtLst.isDirectory()) return { ok: false, error: "目标必须是目录", code: "INVALID_NAME" };
    await assertNoSymlink(root, srcAbs);
    await assertNoSymlink(root, tgtAbs);
    try {
      await fs.promises.access(tgtAbs, fs.constants.W_OK);
    } catch {
      return { ok: false, error: "目标目录只读或无写权限", code: "READ_ONLY" };
    }
    if (srcLst.isDirectory() && isDirEqualOrChild(srcAbs, tgtAbs)) {
      return { ok: false, error: "不能将目录移动到自身或其子目录", code: "CONFLICT" };
    }
    const baseName = basename(srcAbs);
    const dstAbs = join(tgtAbs, baseName);
    if (dstAbs !== root && !dstAbs.startsWith(root + sep)) {
      return { ok: false, error: "新路径越出项目根目录", code: "OUTSIDE_ROOT" };
    }
    if (dirname(srcAbs) === tgtAbs) {
      const cur = "/" + relative(root, srcAbs).replace(/\\/g, "/");
      return { ok: true, oldPath: srcRel, path: cur, name: baseName };
    }
    try {
      await fs.promises.lstat(dstAbs);
      return { ok: false, error: "目标目录已存在同名文件或目录", code: "CONFLICT" };
    } catch {
      /* 目标不存在, 继续 */
    }
    await fs.promises.rename(srcAbs, dstAbs);
    const newPath = (tgtRel === "/" ? "" : tgtRel) + "/" + baseName;
    return { ok: true, oldPath: srcRel, path: newPath, name: baseName };
  } catch (e) {
    return localFileOpError(e);
  }
});

/** List PIDs of other processes with the same image name as this executable (Windows only). */
function otherDesktopProcessIds(): number[] {
  if (process.platform !== "win32") return [];
  try {
    const image = basename(process.execPath);
    const result = spawnSync("tasklist", ["/FI", `IMAGENAME eq ${image}`, "/FO", "CSV", "/NH"], {
      windowsHide: true,
      encoding: "utf8",
      timeout: 5000,
    });
    const pids: number[] = [];
    for (const line of (result.stdout || "").split(/\r?\n/)) {
      const match = line.match(/^"([^"]+)","(\d+)"/);
      if (match && Number(match[2]) !== process.pid) pids.push(Number(match[2]));
    }
    return pids;
  } catch {
    return [];
  }
}

// ——— 生命周期 ———
// 单实例锁：避免重复启动多个进程（每个都会反连注册同一节点，造成 4 个进程 / 节点冲突）
const elevatedLaunch = process.platform === "win32" && process.argv.includes(ELEVATED_FLAG);
let gotLock = app.requestSingleInstanceLock();
if (!gotLock && elevatedLaunch && windowsElevated() && process.env.MOBIUS_DESKTOP_ELEVATED_CHILD !== "1") {
  // 右键“以管理员权限打开”遇到已运行的非管理员实例：旧实例收到 --elevated 后会让位退出，
  // 等它的进程全部退出后，再拉起一个新的提权进程接管单实例锁。
  // An elevated launch met a running non-admin instance: it steps aside on --elevated,
  // so wait for its processes to exit, then start one fresh elevated process to take over.
  const others = otherDesktopProcessIds();
  const deadline = Date.now() + 6000;
  while (otherDesktopProcessIds().some((pid) => others.includes(pid)) && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
  }
  const stillRunning = otherDesktopProcessIds().some((pid) => others.includes(pid));
  bootLog(`elevated takeover others=${others.join(",") || "-"} stillRunning=${stillRunning ? "yes" : "no"}`);
  if (!stillRunning) {
    const child = spawn(process.execPath, process.argv.slice(1), {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, MOBIUS_DESKTOP_ELEVATED_CHILD: "1" },
    });
    child.unref();
  }
  app.quit();
} else if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    if (process.platform === "win32" && argv.includes(ELEVATED_FLAG) && !windowsElevated()) {
      // 用户要求以管理员权限打开：非管理员实例持久化标签后退出，把单实例让给提权进程。
      // User requested an elevated launch: persist tabs and exit so the elevated instance can take over.
      bootLog("elevated handoff: exiting non-admin instance");
      persistTabs();
      app.quit();
      return;
    }
    const requested = openPathArgument(argv);
    if (requested) pendingOpenPath = requested;
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
      if (requested && creds) void openRequestedPath(requested);
    }
  });

  app.whenReady().then(async () => {
    ensureWindowsContextMenu(app.getPath("userData"));
    ensureWindowsUninstallEntry({ version: app.getVersion(), userDataDir: app.getPath("userData") });
    aimuxEnabled = getAimuxEnabled();
    buildMenu();
    createWindow();

    // 启动恢复：有保存的凭据就静默重登直进；否则进登录页
    // serverUrl 从纯文本 server-url.json 读取（不在加密文件中）
    const saved = loadCreds();
    let savedUrl = loadServerUrl();
    if (!savedUrl) {
      savedUrl = loadServerFromOldCreds(); // 迁移：旧格式 URL 在 secrets.enc 里
      if (savedUrl) saveServerUrl(savedUrl);
    }
    if (savedUrl) serverUrl = savedUrl;
    bootLog(`startup restore saved=${saved ? "yes" : "no"} savedUrl=${savedUrl || "-"} nutshellAiOrigin=${saved?.nutshellAiOrigin || "-"}`);
    if (saved?.nutshellAiOrigin) {
      try {
        const origin = new URL(saved.nutshellAiOrigin);
        if (origin.protocol !== "https:" || origin.origin !== saved.nutshellAiOrigin) throw new Error("Invalid saved origin");
        const result = await fetch(`${origin.origin}/api/auth/me`, { redirect: "error", signal: AbortSignal.timeout(8000), headers: { Authorization: `Bearer ${saved.jwt}` } });
        bootLog(`startup /api/auth/me status=${result.status}`);
        if (result.ok) {
          serverUrl = origin.origin;
          creds = saved;
          void bootDesktop();
          return;
        }
      } catch (e) { bootLog(`startup /api/auth/me failed: ${e instanceof Error ? e.message : String(e)}`); }
    } else if (saved && serverUrl) {
      const r = await doLogin(serverUrl, saved.username, saved.password);
      bootLog(`startup password re-login ${"error" in r ? "failed: " + r.error : "ok"}`);
      if (!("error" in r)) {
        creds = { ...saved, jwt: r.jwt, user: r.user, identifier: r.identifier };
        saveCreds(creds);
        void bootDesktop();
        return;
      }
    }
    mainWindow?.loadFile(join(currentDir, "../renderer/index.html"));

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

app.on("window-all-closed", () => {
  if (!isMac) app.quit();
});

// 退出时停止续租，由 watchdog 清理守护进程；管理员实例退出时直接终止守护进程，避免普通实例复用提权守护进程。
// Stop renewing on exit and let the watchdog clean up the daemon; an elevated instance terminates it outright
// so a later normal instance cannot adopt an elevated daemon.
app.on("before-quit", () => {
  persistTabs(); // 兜底：退出前再存一次当前 tab 列表。
  tabManager?.destroyAll();
  void stopAllPortForwards();
  void supervisor?.stop(process.platform === "win32" && windowsElevated());
});
