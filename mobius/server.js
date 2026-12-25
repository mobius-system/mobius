/**
 * server.js — MOBIUS Mobius (主栈, 原 v2 实验栈接管生产)
 *
 * 架构 (v1.9 起):
 *   - 直接通过 tmux 启动 claude CLI 子进程, 输出靠 ~/.claude/projects/<cwd>/<sid>.jsonl 监听
 *   - 不依赖外部 Bridge 或 @anthropic-ai/claude-agent-sdk
 *   - 走 backend/agents/ 抽象层, 默认 backend = 'tmux-claude-code' (见 backend/agents/tmux-claude-code.js)
 *
 * 端口: 45614 (HTTP+WS)
 * 启动: python3 start.py (项目根目录) -> 调用 mobius/start_product.py
 */

const express = require('express');
const cors = require('cors');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');

const { AGENT_TMUX_SOCKET, PORT, PUBLIC_DIR, TEST_ROOT } = require('./backend/config');
const NODE_ENV = process.env.NODE_ENV || 'development';
const VERSION = require('./package.json').version;
const SERVER_STARTED_AT_MS = Date.now();

function readGitCommit() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: TEST_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || null;
  } catch (_) {
    return null;
  }
}

const GIT_COMMIT = readGitCommit();
const CODE_VERSION = GIT_COMMIT ? `${VERSION}+${GIT_COMMIT}` : VERSION;

// preflight 已经在 agents/tmux-claude-code.js 模块加载时跑过 (proxy_envs.bash / proxy_claude.conf /
// tmux / proxychains / claude 缺一不可, 缺则 process.exit(1)). 这里不重复.
const { db } = require('./db');

// ===== Express =====
const app = express();
app.use(cors());
// only-guest 模式: 普通用户只能访问拓展相关路径；挂在 body 解析之前，避免被拒请求先被解析。
// Only-guest gate: ordinary users may only reach extension routes; mounted before body parsing.
const onlyGuestMode = require('./backend/services/only-guest-mode');
app.use((req, res, next) => {
  if (onlyGuestMode.isOnlyGuestRequestBlocked(req)) {
    return res.status(403).json({ error: '当前账号仅允许访问拓展接口', code: 'EXTENSION_GUEST_ONLY' });
  }
  next();
});
const defaultJsonParser = express.json({ limit: '10mb' });
const memoryJsonParser = express.json({ limit: '60mb' });
function isMemoryApiPath(req) {
  const p = req.path || '';
  return p === '/api/memories'
    || p.startsWith('/api/memories/')
    || /^\/api\/projects\/[^/]+\/memories(?:\/|$)/.test(p);
}
// /aimux_bridge/* 走原生反代, body 必须 byte-for-byte 透传给 bridge, 不能被 express.json() 消费.
function isAimuxBridgePath(req) {
  const p = req.path || '';
  return p === '/aimux_bridge' || p.startsWith('/aimux_bridge/');
}
function isMultipartPath(req) {
  const p = req.path || '';
  return p === '/api/upload'
    || p === '/api/assistant/transcribe'
    || p === '/api/voice/upload'
    || p.startsWith('/api/upload/')
    || p.startsWith('/api/files/upload')
    || p === '/static_share/upload'
    || (p.startsWith('/api/projects/') && p.endsWith('/import-zip'));
}
app.use((req, res, next) => {
  if (isMemoryApiPath(req) || isAimuxBridgePath(req) || isMultipartPath(req)) return next();
  return defaultJsonParser(req, res, next);
});

// REST JSON 响应 gzip 压缩. 必须在路由之前挂载 (惰性拦截 res.end).
// 中间件内部显式跳过 text/event-stream / 已编码响应, 不影响 sessions.ts 的流式 SSE gzip.
const apiGzip = require('./backend/middleware/api-gzip').apiGzip;
app.use(apiGzip);
const { isExtensionGuestRequest } = require('./backend/services/extension-guest-agent');
// Public login entry points must stay reachable even when the browser still carries a stale
// token (for example an account whose explicit guest membership restricts main-system APIs).
function isAuthEntryPath(req) {
  const p = req.path || '';
  return p === '/api/auth/config'
    || p === '/api/auth/branding'
    || p === '/api/auth/login'
    || p.startsWith('/api/auth/external/');
}
app.use((req, res, next) => {
  const extensionApi = req.path.startsWith('/api/ext/');
  const extensionStatic = ['GET', 'HEAD'].includes(req.method) && req.path.startsWith('/extension/');
  if (!extensionApi && !extensionStatic && !isAuthEntryPath(req) && isExtensionGuestRequest(req)) {
    return res.status(403).json({ error: '访客只能访问拓展接口', code: 'EXTENSION_GUEST_ONLY' });
  }
  next();
});

// ── mount v1 backend/routes (auth/projects/issues/skills/memories/files/health) ──
// 这些路由读 users/projects/issues 等共享表, 不动 sessions, 完全可复用.
const authRoutes = require('./backend/routes/auth');
const tasksRoutes = require('./backend/routes/tasks');
const messagesRoutes = require('./backend/routes/messages');
const projectsRoutes = require('./backend/routes/projects');
const { router: issuesRoutes, projectScoped: issuesUnderProject } = require('./backend/routes/issues');
const { router: sessionsRoutes, issueScoped: sessionsUnderIssue } = require('./backend/routes/sessions');
const { router: multiagentCommunicationRoutes } = require('./backend/routes/multiagent-communication');
const { router: researchesRoutes, projectScoped: researchesUnderProject, researchScoped: sessionsUnderResearch, blackboardRouter, graphRouter } = require('./backend/routes/researches');
const { router: skillsRoutes, projectScoped: skillsUnderProject } = require('./backend/routes/skills');
const { router: skillMarketRoutes } = require('./backend/routes/skill-market');
const { router: memoriesRoutes, projectScoped: memoriesUnderProject } = require('./backend/routes/memories');
const searchRoutes = require('./backend/services/search/router');
const filesRoutes = require('./backend/routes/files');
const healthRoutes = require('./backend/routes/health');
const assistantRoutes = require('./backend/routes/assistant');
// 用户个人维度偏好 (首登引导已看标记等), 普通 auth, 非 admin.
const profileRoutes = require('./backend/routes/profile');
const adminRoutes = require('./backend/routes/admin');
const designerEyeRoutes = require('./backend/routes/designer-eye/router');
const extRoutes = require('./backend/routes/ext');
const aimuxRoutes = require('./backend/routes/aimux');
const { router: scheduledWakeupsRoutes } = require('./backend/routes/scheduled-wakeups');
const aimuxBridgeProxy = require('./backend/routes/aimux-bridge-proxy');
// 黑客帝国数字雨: /api/token_stream 反代到本机 token-proxy (server.ts).
const { router: tokenStreamProxyRouter } = require('./backend/routes/token-stream-proxy');
const extensionRegistry = require('./backend/services/extension-registry');

app.use('/api/auth', authRoutes);
// 微信式群聊: 用户列表 + 群(conversations). tsx 即时转译 .ts, 无同名 .js 故 require 解析到 .ts.
app.use('/api/users', require('./backend/routes/users'));
app.use('/api/conversations', require('./backend/routes/conversations'));
// 小莫助理 (「小莫光点」) 闸门 —— 临时措施 (2026-10-13 用户要求): 仅 admin 可用,
// 普通用户对 /api/assistant/* 的一切访问 403. 开关见 backend/services/user-isolation
// 的 ASSISTANT_NORMAL_USER_BLOCKED. 前端入口由 assistant-availability.ts 同步隐藏.
function assistantAccessGuard(req, res, next) {
  // 例外: 语音转文字是普通会话输入框也在用的通用能力 (frontend/src/components/chat.tsx),
  // 不属于「小莫」本体, 不随这次临时屏蔽一起关掉.
  const p = req.path || '';
  if (p === '/transcribe' || p.startsWith('/transcribe/')) return next();
  if (require('./backend/services/user-isolation').assistantAllowedFor(req.user)) return next();
  res.status(403).json({ error: '小莫助理暂时不可用', code: 'ASSISTANT_DISABLED' });
}
app.use('/api/assistant', require('./backend/middleware/auth').auth, assistantAccessGuard, assistantRoutes);
// 用户个人维度偏好: GET/POST /api/profile/tour-first-login-seen (普通 auth, 跨设备生效).
app.use('/api/profile', profileRoutes);
app.use('/api/tasks', tasksRoutes);
app.use('/api/messages', messagesRoutes);
app.use('/api/projects', projectsRoutes);
app.use('/api/user-groups', require('./backend/routes/user-groups'));
app.use('/api/projects/:projectId/issues', issuesUnderProject);
app.use('/api/projects/:projectId/researches', researchesUnderProject);
app.use('/api/projects/:projectId/skills', skillsUnderProject);
app.use('/api/projects/:projectId/memories', memoryJsonParser, memoriesUnderProject);
app.use('/api/issues', issuesRoutes);
app.use('/api/issues/:issueId/sessions', sessionsUnderIssue);
app.use('/api/researches', researchesRoutes);
app.use('/api/researches/:researchId/sessions', sessionsUnderResearch);
app.use('/api', multiagentCommunicationRoutes);
app.use('/api/research-blackboard', blackboardRouter);
app.use('/api/research-graph', graphRouter);
app.use('/api/sessions', sessionsRoutes);
app.use('/access_base64_image', require('./backend/routes/access-base64-image').router);
app.use('/api/session-jobs', require('./backend/routes/session-jobs').router);
app.use('/api/internal/session-reminders', require('./backend/routes/session-reminders').router);
app.use('/api/search', searchRoutes);
app.use('/api/skills', skillsRoutes);
app.use('/api/skill-market', skillMarketRoutes);
app.use('/api/memories', memoryJsonParser, memoriesRoutes);
app.use('/api/admin/designer-eye', designerEyeRoutes);
app.use('/api/admin', adminRoutes);
// 用户隔离 (docker 模式) 的沙箱运维面: 列表 / 强制重建 / 停止 (adminAuth 由路由内部? 否 — 挂在 admin 前缀下, 由 adminRoutes 同款 adminAuth 保护)
app.use('/api/admin/sandboxes', require('./backend/middleware/auth').adminAuth, require('./backend/services/user-isolation/admin-routes'));
app.use('/api/aimux', aimuxRoutes);
app.use('/api/remote_device_name', require('./backend/routes/remote-device-names'));
app.use('/api/scheduled-wake-ups', scheduledWakeupsRoutes);
// /api/token_stream → 本机 token-proxy (数字雨 token 环形缓冲, SSE live tail).
app.use('/api/token_stream', tokenStreamProxyRouter);
// /aimux_bridge/* → 内置 aimux bridge broker (127.0.0.1:AIMUX_BRIDGE_PORT).
//   外层走 mobius JWT auth; 转发时注入 bridge Bearer token.
//   支持 SSE 长连接 (client/events), 见 routes/aimux-bridge-proxy.js.
app.use('/aimux_bridge', aimuxBridgeProxy);
// 拓展系统:
//   /api/extensions/* 元信息 (列表 / manifest / build-status / admin reload)
//   /api/ext         统一调用入口 (POST, worker_thread 跑 handler)
//   /extension/*     拓展前端静态资源 (含按需编译 + loading 页 + 共用 SDK)
app.use('/api/extensions', extRoutes.metaRouter);
app.use('/api/ext', extRoutes.invokeRouter);
const extensionGuestRoutes = require('./backend/routes/extension-guest');
app.use('/api/ext', extensionGuestRoutes.default);
app.use('/extension-guest', extensionGuestRoutes.bootstrapRouter);
// 拓展专用桥接接口: 只放行最小白名单, 全部挂在 /api/ext/* 前缀下
// Extension-scoped bridge aliases: allowlisted capabilities under /api/ext/*
const extensionBridgeRoutes = require('./backend/routes/extension-bridge');
app.use('/api/ext/auth', extensionBridgeRoutes.extensionAuthRouter);
app.use('/api/ext/assistant', extensionBridgeRoutes.extensionAssistantRouter);
app.use('/api/ext/sessions', extensionBridgeRoutes.extensionSessionsRouter);
app.use('/api/ext/token_stream', extensionBridgeRoutes.extensionTokenStreamRouter);
app.use('/api/ext/models', extensionBridgeRoutes.extensionModelsRouter);
app.use('/api/ext/business-billing', extensionBridgeRoutes.extensionBusinessBillingRouter);
app.use('/api/ext', (_req, res) => res.status(404).json({ error: '未找到拓展接口' }));
app.use('/extension', extRoutes.staticRouter);
// 桌面客户端 webhook: CI 发版后通知服务器同步产物到 /desktop-builds/。
app.use('/api/webhook', require('./backend/routes/webhook-desktop').router);
// /_next/* (Next.js chunk/runtime 走绝对根路径, 不带 /extension/ 前缀).
// 见 routes/ext.js 里 unprefixedNextRouter 的注释, 要先于 catchall 之前.
app.use('/_next', extRoutes.unprefixedNextRouter);
// files.js 的路由名是相对 /api 写的 (/files, /files/mkdir, /files/read,
// /upload, /download) — 前端 PathPicker/FileManager/上传/下载 全
// 按 /api/files、/api/files/mkdir、/api/upload、/api/download 调. 故必须挂在
// /api 而非 /api/files (后者会变成 /api/files/files 一类, 全 404 → "读取目录失败").
// 放在所有 /api/<具体> 之后: 那些已先匹配响应, 不会落到这里.
app.use('/api', filesRoutes);
app.use('/api/health', healthRoutes);

// ===== 静态网页 / 文件分享 =====
// 故意挂在 /static_share 而不是 /api: 返回的访问地址就是公网直链.
// 路由内部按 DB 记录鉴权与过期判定, 且必须早于下面的 SPA catchall 挂载.
const staticShareRoutes = require('./backend/routes/static-share');
app.use('/static_share', staticShareRoutes);

// ===== code-server 反向代理(v1.9 主栈, 从旧 gateway 移植) =====
// /code-server/<userId>__<projectId>/* → per-(user, project) lazy spawn 的 code-server 进程
// JWT 鉴权 (cookie cc_cs_jwt 或 ?_jwt=token), 详见 backend/routes/code-server-proxy.js
const codeServerProxy = require('./backend/routes/code-server-proxy');
app.use('/code-server', codeServerProxy.router);
app.use('/api/admin/code-server', codeServerProxy.adminRouter);

// ===== Web 终端 (会话内弹窗) =====
// /api/terminal/ws?sid=<sessionId>&token=<jwt> → node-pty 鉴权 WS 终端.
// cwd 取 session 所属项目 bind_path. 详见 backend/routes/web-terminal.ts.
const webTerminal = require('./backend/routes/web-terminal');

// ===== Health =====
app.get('/api/v2/health', (req, res) => {
  const now = Date.now();
  res.json({
    service: 'mobius-system',
    version: VERSION,
    code_version: CODE_VERSION,
    git_commit: GIT_COMMIT,
    git_commit_short: GIT_COMMIT ? GIT_COMMIT.slice(0, 7) : null,
    started_at: new Date(SERVER_STARTED_AT_MS).toISOString(),
    started_at_ms: SERVER_STARTED_AT_MS,
    uptime_ms: now - SERVER_STARTED_AT_MS,
    env: NODE_ENV,
    port: PORT,
    backend: `agents/tmux + jsonl-watcher (socket=${AGENT_TMUX_SOCKET})`,
  });
});

app.get('/api/v2/hello', (req, res) => {
  res.json({ msg: 'hello from mobius 🧪', t: new Date().toISOString() });
});

// DB 体检: 列出 v2 表行数 + 共享表行数, 证明两边不串
app.get('/api/v2/db-check', (req, res) => {
  try {
    const result = {
      shared_tables: {
        users: db.prepare('SELECT COUNT(*) as c FROM users').get().c,
        projects: db.prepare('SELECT COUNT(*) as c FROM projects').get().c,
        issues: db.prepare('SELECT COUNT(*) as c FROM issues').get().c,
        researches: db.prepare('SELECT COUNT(*) as c FROM researches').get().c,
        sessions_v1: db.prepare('SELECT COUNT(*) as c FROM sessions').get().c,
        messages_v1: db.prepare('SELECT COUNT(*) as c FROM messages').get().c,
      },
      v2_tables: {
        sessions_v2: db.prepare('SELECT COUNT(*) as c FROM sessions_v2').get().c,
        messages_v2: db.prepare('SELECT COUNT(*) as c FROM messages_v2').get().c,
      },
    };
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ===== Product frontend =====
// start_product.py runs `npm run build` first, which writes the SPA into
// mobius/public. Debug mode still uses the Vite dev server on VITE_PORT.
const PUBLIC_INDEX = path.join(PUBLIC_DIR, 'index.html');

// 静态资源缓存策略 (修复 logo.png / 哈希 chunk 等每次重新下载的问题).
// express.static 默认 Cache-Control: public, max-age=0 → 浏览器每次导航都要
// 重新验证 (即便 ETag 命中也得多一次往返; 清缓存/首进站后每次全量重下).
// 这里按文件类型分级 (setHeaders 在 express 默认头之后调用, res.setHeader 覆盖):
//   - assets/*   构建产物带内容哈希 (文件名变即内容变) → 1 年 immutable, 浏览器永不重验;
//   - index.html SPA 入口 (无哈希)                  → no-cache, 每次校验拿新部署 (ETag 不变则 304);
//   - 其他        logo.png / favicon 等公开文件      → 1 小时缓存, 到期后重验.
// ETag / Last-Modified 由 express.static 默认开启, 命中时仍走 304 省带宽.
function setStaticCacheHeaders(res, filePath) {
  const rel = path.relative(PUBLIC_DIR, filePath).split(path.sep).join('/');
  if (rel.startsWith('assets/')) {
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  } else if (rel === 'index.html' || rel.startsWith('designer-eye/')) {
    // 设计师之眼是独立、非哈希 ES module；主站和所有拓展都引用固定 URL。
    // 每次重验可避免自迭代部署后旧 tab 在 1h 内继续使用过期模块。
    res.setHeader('Cache-Control', 'no-cache');
  } else {
    res.setHeader('Cache-Control', 'public, max-age=3600');
  }
}

app.use(express.static(PUBLIC_DIR, {
  etag: true,
  lastModified: true,
  setHeaders: setStaticCacheHeaders,
}));

// ===== 桌面客户端分发 =====
// build.py --build-electron 把产物产到 mobius/desktop-builds/, 并写 manifest.json。
// 故意不放 public: vite emptyOutDir:true 每次前端构建会清空 mobius/public。
// 用自建中间件而非裸 express.static: 未命中直接 404 (不回退到 SPA index.html),
// 且 zip/dmg 给正确 Content-Type + nosniff, manifest.json no-cache (见方案 §2.6/§A3)。
const DESKTOP_BUILDS_DIR = path.join(__dirname, 'desktop-builds');
const { createBuildsRouter: createDesktopBuildsRouter } = require('./backend/middleware/builds-static');
app.use('/desktop-builds', createDesktopBuildsRouter(DESKTOP_BUILDS_DIR));

// ===== 移动客户端分发 =====
// build.py --build-mobile 从 momo-mobile 项目 (d78c6e39) 拷 arm64 / armeabi-v7a APK 到
// mobius/mobile-builds/。同样用自建中间件 (未命中 404, 正确 Content-Type)。
const MOBILE_BUILDS_DIR = path.join(__dirname, 'mobile-builds');

// ===== 设计稿预览(不受 vite 构建清空影响) =====
// mobius/design-mockups/ 下的设计效果图, 走 /design/ 同源静态(正确 image Content-Type)。
const DESIGN_MOCKUPS_DIR = path.join(__dirname, 'design-mockups');
const { createBuildsRouter: createDesignMockupsRouter } = require('./backend/middleware/builds-static');
app.use('/design', createDesignMockupsRouter(DESIGN_MOCKUPS_DIR));
const { createBuildsRouter: createMobileBuildsRouter } = require('./backend/middleware/builds-static');
app.use('/mobile-builds', createMobileBuildsRouter(MOBILE_BUILDS_DIR));

// ===== 命令行终端安装包分发 =====
// mobius/installers/ 下是 TUI 的可双击安装包 (.cmd), 由
// mobius/tui/scripts/build-install-cmd.py 从 install.ps1 生成后随仓库提交。
// 走 createBuildsRouter: 未知扩展名 → application/octet-stream, 浏览器直接下载;
// 不放 public/ 是因为 vite 每次构建会清空该目录。
const INSTALLERS_DIR = path.join(__dirname, 'installers');
const { createBuildsRouter: createInstallersRouter } = require('./backend/middleware/builds-static');
// 用户会反复重下同一个文件名 (修好启动器后重试), 所以强制 no-cache (ETag 仍在, 命中时 304)。
app.use('/installers', createInstallersRouter(INSTALLERS_DIR, { cacheControl: 'no-cache' }));

app.get('*', (req, res, next) => {
  const p = req.path || '';
  if (p.startsWith('/api') || p.startsWith('/code-server') || p.startsWith('/extension')) {
    return next();
  }
  // 下载分发前缀: 中间件已对未命中返回 404; 这里再显式排除, 双保险避免 SPA 把它当路由回退到 index.html。
  if (p.startsWith('/desktop-builds') || p.startsWith('/mobile-builds') || p.startsWith('/installers')) {
    res.status(404);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.send('404 Not Found\n');
  }
  // 静态分享前缀未命中时返回 404, 不回落 SPA (避免把无效分享链接渲染成首页)
  // Unmatched share paths 404 instead of falling back to the SPA entry
  if (p === '/static_share' || p.startsWith('/static_share/')) {
    res.status(404);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.send('404 Not Found\n');
  }
  if (!fs.existsSync(PUBLIC_INDEX)) return next();
  const legacy = /^\/u\/([A-Za-z0-9_-]+)(?=\/|$)/.exec(p);
  if (legacy) {
    const canonical = require('./backend/repositories/users').Users.canonicalUsernameForRoute(legacy[1]);
    if (canonical && canonical.toLowerCase() !== legacy[1].toLowerCase()) {
      return res.redirect(302, `/u/${encodeURIComponent(canonical)}${req.originalUrl.slice(legacy[0].length)}`);
    }
  }
  // SPA 路由回退到 index.html, 同样 no-cache 以便拿到新部署 (ETag 不变则 304).
  return res.sendFile(PUBLIC_INDEX, {
    lastModified: true,
    headers: { 'Cache-Control': 'no-cache' },
  });
});

// ===== 后台巡检: 被遗忘的 running.flag =====
const { startForgottenFlagScanner } = require('./backend/services/forgotten-flag-scanner');
const { startInactiveTmuxCleaner } = require('./backend/services/inactive-tmux-cleaner');
const { startResearchBlackboardDeliveryScanner } = require('./backend/services/research-blackboard');
const { startExtensionScheduler } = require('./backend/services/extension-scheduler');
const { startScheduledWakeupScheduler } = require('./backend/services/scheduled-wakeup-scheduler');
const { startAgentStatusSyncer } = require('./backend/services/agent-status-syncer');
const { startSessionStatusRefresher } = require('./backend/services/session-status-refresher');
const { startSessionTitleSyncer } = require('./backend/services/session-title-syncer');
const { startSessionTitleGenerator } = require('./backend/services/session-title-generator');

// ===== 启动 =====
const server = http.createServer(app);

// code-server 需要 HTTP upgrade 反代; Web 终端需要 WS upgrade; Mobius session chat 改为 SSE + HTTP POST.
server.on('upgrade', (req, socket, head) => {
  if (isExtensionGuestRequest(req) || onlyGuestMode.isOnlyGuestUpgradeBlocked(req)) { socket.destroy(); return; }
  const p = (req.url || '').split('?')[0];
  if (p.startsWith('/code-server/')) {
    codeServerProxy.handleUpgrade(req, socket, head);
  } else if (p.startsWith('/api/terminal/')) {
    webTerminal.handleUpgrade(req, socket, head);
  } else if (p === '/aimux_bridge/api/forward') {
    aimuxBridgeProxy.handleUpgrade(req, socket, head);
  } else {
    socket.destroy();
  }
});

// 桌面客户端产物同步: 启动后延迟首次同步, 之后按固定间隔周期性从 GitHub Release 拉取。
// 多服务器: 每台独立运行, 不需要 webhook 或互相知道对方。MOBIUS_DESKTOP_SYNC_INTERVAL_MIN 可调间隔。
function startDesktopBuildsSyncer() {
  if (/^(0|false|no)$/i.test(process.env.MOBIUS_DESKTOP_SYNC_ENABLED || '')) return;

  const initDelay = Number(process.env.MOBIUS_DESKTOP_SYNC_INIT_DELAY_MS || 30000);
  const intervalMin = Number(process.env.MOBIUS_DESKTOP_SYNC_INTERVAL_MIN || 60);
  const intervalMs = intervalMin * 60 * 1000;

  const runSync = async () => {
    try {
      const { syncDesktopBuilds, syncMobileBuilds } = require('./backend/services/sync-desktop-builds');
      const r = await syncDesktopBuilds({
        log: (...args) => console.log('[mobius/desktop-sync]', ...args),
      });
      if (r.downloaded > 0) {
        console.log(`[mobius/desktop-sync] ${r.tag}: ${r.downloaded} downloaded, ${r.skipped} cached → ${r.dest}`);
      }
      // 移动端 APK 与桌面端同源同构, 一并同步 (无 mobile Release 时内部静默跳过)。
      // MOBILE_SYNC_ENABLED=0 可单独关闭(本机构建机直接部署 mobile-builds/, 避免同步器
      // 用 GitHub Release 的旧版本覆盖本地新部署并清理非 Release APK)。
      let m = null;
      if (!/^(0|false|no)$/i.test(process.env.MOBILE_SYNC_ENABLED || '')) {
        m = await syncMobileBuilds({
          log: (...args) => console.log('[mobius/mobile-sync]', ...args),
        });
      }
      if (m && m.downloaded > 0) {
        console.log(`[mobius/mobile-sync] ${m.tag}: ${m.downloaded} downloaded, ${m.skipped} cached → ${m.dest}`);
      }
    } catch (e) {
      console.warn('[mobius/desktop-sync] 同步异常(下次重试):', (e && e.message) || e);
    }
  };

  // 首次延迟启动 (等 server 完全就绪)
  setTimeout(() => {
    runSync();
    // 之后周期性运行
    setInterval(runSync, intervalMs).unref();
  }, initDelay).unref();

  console.log(`[mobius/desktop-sync] 已启动: 首次 ${initDelay / 1000}s 后, 之后每 ${intervalMin}min`);
}

// 部署后自检: 每次重启(含 deploy-version / 自迭代触发的 redeploy)后, 后台跑一组 HTTP 冒烟,
// 结果 append 到 <MOBIUS_LOG_DIR>/self-test.log, 失败绝不阻塞/崩 server。MOBIUS_SELF_TEST_ON_BOOT=0 可关。
function runBootSelfTest() {
  if (/^(0|false|no)$/i.test(process.env.MOBIUS_SELF_TEST_ON_BOOT || '')) return;
  const delay = Number(process.env.MOBIUS_SELF_TEST_BOOT_DELAY_MS || 5000);
  const logFile = path.join(process.env.MOBIUS_LOG_DIR || '/data/logs', 'self-test.log');
  const appendLog = (line) => { try { fs.appendFileSync(logFile, line); } catch (_) { /* 日志写失败忽略 */ } };
  setTimeout(async () => {
    try {
      const { runSelfTest } = require('./tests/self-test-lib');
      const r = await runSelfTest({ base: `http://127.0.0.1:${PORT}` });
      const stamp = new Date().toISOString();
      const failed = r.results.filter((x) => !x.ok);
      const head = `[${stamp}] boot self-test: ✅${r.pass} ❌${r.fail} ⏭${r.skipped} (${r.durationMs}ms)\n`;
      appendLog(head + (failed.length ? failed.map((x) => `  ❌ ${x.name}: ${x.error || x.reason || ''}`).join('\n') + '\n\n' : '\n'));
      console.log(`[mobius/self-test] boot: ✅${r.pass} ❌${r.fail} ⏭${r.skipped} → ${logFile}`);
    } catch (e) {
      appendLog(`[${new Date().toISOString()}] boot self-test ERROR: ${(e && e.message) || e}\n`);
      console.warn('[mobius/self-test] boot 异常(已忽略):', (e && e.message) || e);
    }
  }, delay).unref();
}

// 登录层启动门禁: USE_CLOUD_USER_DATABASE_IMPL 选中的实现不可用时, 不监听、直接退出.
// Login-layer boot gate: when the selected implementation is unusable, do not listen; exit.
require('./backend/auth').bootstrapAuth().then(() => {
server.listen(PORT, () => {
  console.log(`[mobius] MOBIUS Mobius listening on http://0.0.0.0:${PORT}`);
  console.log(`[mobius] health: http://0.0.0.0:${PORT}/api/v2/health`);
  console.log(`[mobius] backend: tmux agents (socket=${AGENT_TMUX_SOCKET}, window-per-session) + jsonl-watcher`);
  // 启动即确保 agent 专用 tmux server (tmux -L mobius-agent) 存在: 不存在则创建,
  // 并固定 default-terminal=tmux-256color, 使所有 detached agent pane 的 $TERM 一致.
  try {
    require('./backend/services/user-isolation').onBackendStart();
    require('./backend/services/user-isolation-for-ext/container').startGuestContainerReaper();
  } catch (e) {
    console.warn('[mobius] user-isolation onBackendStart failed:', e.message);
  }
  try {
    require('./backend/agents/tmux-operation-log').ensureAgentTmuxServer();
  } catch (e) {
    console.warn(`[mobius] tmux agent server 启动初始化失败 (socket=${AGENT_TMUX_SOCKET}, 将在首次使用时重试):`, e.message);
  }
  // 拓展系统启动 diff: 扫描 mobius/extension/<name>/extension.json, 与 projects(kind=extension) 同步.
  try {
    const r = extensionRegistry.reload();
    console.log(`[mobius] extension registry: ${r.count} loaded, ${r.errors.length} errors`);
    for (const e of r.errors) console.warn(`[mobius/ext] ${e.name}: ${e.error}`);
  } catch (e) {
    console.warn('[mobius/ext] registry 初始化失败:', e.message);
  }
  // 每 60s 扫描所有 session: agent 已停工但 running.flag 未删除, 或 session
  // 完成/失败 flag 发生变化 → 写 backend_worker_log 并触发小莫回调.
  startForgottenFlagScanner();
  // 自动清理 24h 以上无活动的 tmux agent window, 防止后台 TUI 长期挂着占资源.
  startInactiveTmuxCleaner();
  // Research Blackboard 独立投递 worker: 扫描 blackboard.jsonl 中未投递记录,
  // 以纯后端方式批量投递到 research agents.
  startResearchBlackboardDeliveryScanner();
  // 拓展通用定时器: 扫描 protected_data/extension/<name>/schedules/*.json,
  // 到点后以对应用户身份触发该拓展 handler.
  // 已按需求禁用 (self-cognition / arxiv 等扩展会按 schedule 自动建会话);
  // 恢复方式: 环境变量 EXTENSION_SCHEDULER_ENABLED=true.
  if (process.env.EXTENSION_SCHEDULER_ENABLED === 'true') {
    startExtensionScheduler();
  } else {
    console.log('[mobius] extension scheduler disabled (EXTENSION_SCHEDULER_ENABLED!=true)');
  }
  // Mobius 定时唤醒: 扫描 SQLite 中到期任务，通过标准 Session 消息链路投递提醒
  // Mobius scheduled wake-ups scan durable SQLite tasks and deliver through the normal Session message path
  startScheduledWakeupScheduler();
  // agent_status 快查字段的热点刷新: 每 2s 只重算「近 15 分钟有活动」∪「当前 alive」的
  // 那一小撮会话 (实测 5~15 行 vs 全表 2664 行), 侧栏读到的新鲜度由此保证.
  startSessionStatusRefresher();
  // agent_status 全表兜底: 每 60s 用与 /api/sessions/:id/status 相同的判定重算
  // 活跃态 session 的 agent_status 并写回; 终态(failed/stale)每小时扫一次.
  // 热点之外的冷行变化极慢, 由这一层兜底即可.
  startAgentStatusSyncer();
  // 自动生成 Session 标题: 订阅 agent shared watcher 的 raw_entry 事件; 功能默认关闭,
  // 开启后仅在 agent 明确产出 type=ai-title 时更新, 不走前端/SSE 回灌/状态轮询.
  startSessionTitleSyncer();
  // 兜底自动生成 Session 标题: codex / gpt-5.5 等 tmux-codex 后端不产 type=ai-title,
  // 由本生成器周期扫描, 用会话自身模型把首条提问浓缩成标题写回 name。受同一开关控制。
  startSessionTitleGenerator();
  // 桌面客户端产物同步：启动后首次同步 (延迟 30s, 让 server 完全就绪),
  // 之后每 30 分钟自动检查一次。多服务器: 每台独立运行, 互不依赖。
  // MOBIUS_DESKTOP_SYNC_ENABLED=0 可关闭。
  try {
    startDesktopBuildsSyncer();
  } catch (e) {
    console.warn('[mobius/desktop-sync] 初始化失败(已忽略):', e.message);
  }
  // 部署后自检(后台 fire-and-forget, 失败不影响 server)。
  runBootSelfTest();
});
});

// 优雅退出
let shuttingDown = false
function shutdown(sig) {
  if (shuttingDown) return // reload/双信号防重入
  shuttingDown = true
  console.log(`[v2] received ${sig}, shutting down...`)
  // 立即拒新连接 + 强制断开所有在途连接(13 个 SSE + web-terminal WS 等长连接), 让 server.close
  // 回调毫秒级触发、老 worker 秒退. 否则长连接让 server.close 永不回调、老 worker 卡着不退,
  // cluster reload 时会被 PM2 丢跟踪 → 幽灵 worker(仍持 listen socket 用旧代码接客, 间歇"修了不生效").
  try { server.closeAllConnections() } catch { /* 老版 Node 无此方法时回落到下面的硬退兜底 */ }
  server.close(() => {
    console.log('[v2] closed.')
    process.exit(0)
  })
  // 硬退兜底, 必须小于 ecosystem kill_timeout(8000ms): 保证老 worker 在 PM2 丢跟踪前一定退出.
  setTimeout(() => process.exit(1), 3000)
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
