const path = require('path');

const TEST_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_MODEL_KEY = 'codex';
const DEFAULT_AGENT_BACKEND = 'tmux-codex';
// All Mobius agent hubs use this dedicated tmux server socket instead of the
// caller's/default tmux server. `tmux -L` accepts a socket name, not a path.
const AGENT_TMUX_SOCKET = String(process.env.MOBIUS_AGENT_TMUX_SOCKET || 'mobius-agent').trim() || 'mobius-agent';

// 工作区根, 也是唯一的工作区根: 每个账号的 work_dir = WORKSPACE_ROOT/<userId>,
// 新建项目的 bind_path 必须落在该用户 work_dir 之内 (见 routes/projects.ts resolveBindPath)。
// 普通用户只允许在工作区根下创建工作目录 (见 repositories/users.ts assertWorkDirAssignable);
// 管理员可以显式指定别处 (例如自己的家目录)。
// 容器默认把持久化工作区放在 /data/workspace; 现有部署通过 .env 显式覆盖旧路径以免迁移。
const WORKSPACE_ROOT = process.env.WORKSPACE_ROOT || '/data/workspace';
// 工作目录按 username 派生 (不是 uuid): 目录名要人可读且跨部署稳定, 与历史目录一致.
// The work dir derives from the username, never the uuid, so the on-disk name stays readable and stable.
function workDirFor(username) {
  return path.join(WORKSPACE_ROOT, String(username));
}

const MOBIUS_DATA_PATH = process.env.MOBIUS_DATA_PATH || '/data';

// 莫比乌斯在项目仓库根 / 工作目录下使用的"隐藏工作缓存目录"名 (.imac / .mobius ...).
// 单一真相源: 后端所有 path.join(root, '.imac', ...) 都应使用本常量, 不要再硬编码 '.imac'.
// 由 .env 注入: 新装默认 .mobius (.env.default), 旧部署可保留 .imac (.env) 以免数据迁移.
const HIDDEN_FOLDER_NAME = process.env.MOBIUS_HIDDEN_FOLDER_NAME || '.mobius';

// Branding: 顶部 Logo / 系统名称 / Tab 标题显示控制, 由 .env 注入, 不进管理面板.
//   hideLogo:        直接控制 Logo 图片是否渲染
//   systemNameZh:    若 REPLACE_SYSTEM_NAME=true 用 env 值, 否则用硬编码默认; 同时用作 Tab 标题
//   systemNameEn:    若 REPLACE_SYSTEM_NAME=true 用 env 值, 否则用硬编码默认
// 替换模式下留空字符串即可"隐藏"对应位置的文字.
const DEFAULT_BRANDING_ZH = '莫比乌斯AI';
const DEFAULT_BRANDING_EN = 'Mobius';
const BRANDING_REPLACE_SYSTEM_NAME = process.env.MOBIUS_ADVANCED_REPLACE_SYSTEM_NAME === 'true';
const BRANDING = Object.freeze({
  hideLogo: process.env.MOBIUS_ADVANCED_HIDE_LOGO === 'true',
  systemNameZh: BRANDING_REPLACE_SYSTEM_NAME
    ? String(process.env.MOBIUS_ADVANCED_REPLACE_SYSTEM_NAME_ZH ?? '')
    : DEFAULT_BRANDING_ZH,
  systemNameEn: BRANDING_REPLACE_SYSTEM_NAME
    ? String(process.env.MOBIUS_ADVANCED_REPLACE_SYSTEM_NAME_EN ?? '')
    : DEFAULT_BRANDING_EN,
});
const CORE_DATA_PATH = process.env.CORE_DATA_PATH || '/data/protected_data';
const MODEL_ACCESS_PATH = process.env.MODEL_ACCESS_PATH || path.join(MOBIUS_DATA_PATH, 'model-access.json');
const BACKEND_WORKER_LOG_DIR = path.join(CORE_DATA_PATH, 'backend_worker_log');

// 黑客帝国数字雨 · token 中转代理监听地址 (独立 pm2 进程 mobius-system-tokenproxy).
// .withproxy.json 会把 ANTHROPIC_BASE_URL 指向这里, server.ts 解码后转发到真实上游.
// 仅 127.0.0.1 loopback. 三道闸: boot_utils RUNTIME_SETTINGS + ecosystem envKeys + 本处.
const TOKEN_PROXY_HOST = process.env.MOBIUS_TOKEN_PROXY_HOST || '127.0.0.1';
const TOKEN_PROXY_PORT = parseInt(process.env.MOBIUS_TOKEN_PROXY_PORT || '45630', 10);
const TOKEN_PROXY_BASE_URL = `http://${TOKEN_PROXY_HOST}:${TOKEN_PROXY_PORT}`;

// 用户隔离模式: landlock (默认, 现状) | docker (普通用户执行面进沙箱容器).
// 真正的消费与校验在 backend/services/user-isolation/config.ts; 这里读取仅作
// 第三道闸登记与 CJS 侧导出. USER_ISOLATION_DOCKER_IMAGE 在 docker 模式下必填,
// 留空 = 启动自检 fail-closed (禁止普通用户, admin 不受影响).
const USER_ISOLATION_METHOD = process.env.USER_ISOLATION_METHOD || 'landlock';
const USER_ISOLATION_DOCKER_IMAGE = process.env.USER_ISOLATION_DOCKER_IMAGE || '';
// 沙箱容器名前缀 (含结尾 "-"): 同机多实例各配一个, 规范化与消费见 services/user-isolation/config.ts
// Sandbox container name prefix (trailing "-" included): one per instance on a host; normalized in services/user-isolation/config.ts
const CONTAINER_NAME_PREFIX = process.env.CONTAINER_NAME_PREFIX || 'mobius-sandbox-';

function parseMobiusSshPort(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  if (!/^[0-9]{1,5}$/.test(text)) return null;
  const port = Number(text);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 443) return null;
  return port;
}

const MOBIUS_SSH_FORWARD_USER = String(process.env.MOBIUS_SSH_FORWARD_USER || 'mobius-forward').trim() || 'mobius-forward';
const MOBIUS_SSH_PORT = parseMobiusSshPort(process.env.MOBIUS_SSH_PORT || '33318');
const MOBIUS_SSH_URL = String(process.env.MOBIUS_SSH_URL || (MOBIUS_SSH_PORT ? `localhost:${MOBIUS_SSH_PORT}` : '')).trim();
const MOBIUS_SSH_FORWARD_DIR = process.env.MOBIUS_SSH_FORWARD_DIR || path.join(CORE_DATA_PATH, 'ssh-forward');
const MOBIUS_SSH_PRIVATE_KEY_PATH = process.env.MOBIUS_SSH_PRIVATE_KEY_PATH
  || process.env.MOBIUS_SSH_KEY_PATH
  || path.join(MOBIUS_SSH_FORWARD_DIR, 'mobius-forward-ed25519');
const MODEL_OPTIONS = {
  opus: {
    id: 'opus-4.8',
    backend: 'tmux-claude-code',
    label: 'Opus',
  },
  codex: {
    id: 'gpt-5.5',
    // Codex 渠道必须是纯英文字母; 配套 TOML: ~/.codex/mobiusdefault.config.toml.
    profileKey: 'mobiusdefault',
    secretEnvKey: 'RIGHTCODE_API_KEY',
    backend: 'tmux-codex',
    label: 'GPT-5.5 (Codex)',
  },
};
const MODELS = Object.fromEntries(Object.entries(MODEL_OPTIONS).map(([key, value]) => [key, value.id]));
const LEGACY_MODEL_KEY_ALIASES = Object.freeze({
  'codex:gpt-5.5': 'codex',
  'claude-opus-4-7': 'opus',
});

function modelKeyFor(modelOrKey) {
  const raw = String(modelOrKey || '').trim();
  const normalized = LEGACY_MODEL_KEY_ALIASES[raw] || raw;
  if (MODEL_OPTIONS[normalized]) return normalized;
  return Object.keys(MODEL_OPTIONS).find((key) => MODEL_OPTIONS[key].id === normalized) || null;
}

function backendNameForModel(modelOrKey) {
  const key = modelKeyFor(modelOrKey);
  return key ? MODEL_OPTIONS[key].backend : DEFAULT_AGENT_BACKEND;
}

const FORGOTTEN_FLAG_GUIDANCE =
  'It seems that the running flag is still present, did you encounter any problems? ' +
  '(1) If you cannot solve the problem, please run `declare_job_failed <session_or_agent_id> "failure reason"` to write `failed.flag` and remove `running.flag`. ' +
  '(2) If you have already finished the job and forgot about the flag, run `declare_job_done <session_or_agent_id>`. ' +
  '(3) If you are waiting for some callback or schedule, just state what you are waiting for and keep waiting.';
const DEFAULT_FORGOTTEN_FLAG_MESSAGE =
  `[A message that comes from the system, not the user]: ${FORGOTTEN_FLAG_GUIDANCE}`;
const LEGACY_FORGOTTEN_FLAG_GUIDANCE =
  'It seems that the running flag is still present; did you encounter any problems? ' +
  '(1) If you cannot solve the problem, please delete `running.flag` and add a `failed.flag`. ' +
  '(2) If you have already finished the job and forgot about the flag, delete it. ' +
  '(3) If you are waiting for some callback or schedule, just state what you are waiting for and keep waiting.';
const LEGACY_FORGOTTEN_FLAG_MESSAGES = Object.freeze([
  LEGACY_FORGOTTEN_FLAG_GUIDANCE,
  `[A message that comes from the system, not the user]: ${LEGACY_FORGOTTEN_FLAG_GUIDANCE}`,
  LEGACY_FORGOTTEN_FLAG_GUIDANCE.replace('present;', 'present,'),
  `[A message that comes from the system, not the user]: ${LEGACY_FORGOTTEN_FLAG_GUIDANCE.replace('present;', 'present,')}`,
]);

function normalizeForgottenFlagMessage(value) {
  const message = String(value ?? '');
  const legacy = LEGACY_FORGOTTEN_FLAG_MESSAGES.find((candidate) => message.startsWith(candidate));
  return legacy ? DEFAULT_FORGOTTEN_FLAG_MESSAGE + message.slice(legacy.length) : message;
}

// 目标 aimux 版本: 安装命令、帮助话术与客户端对齐都从这里取, 避免多处硬编码.
// 由 .env 注入 (AIMUX_VERSION), 未配置时回退到当前发布版本.
const AIMUX_VERSION = String(process.env.AIMUX_VERSION || '0.3.100').trim() || '0.3.100';
// Windows 一键安装脚本序号: 由 .env 注入 (TUI_INSTALLER_VER), 前端据此拼 install-v<N>.ps1 / tui-install-v<N>.cmd.
const TUI_INSTALLER_VERSION = String(process.env.TUI_INSTALLER_VER || '22').trim() || '22';

module.exports = {
  PORT: parseInt(process.env.MOBIUS_PORT || '45614', 10),
  AIMUX_VERSION,
  TUI_INSTALLER_VERSION,
  AGENT_TMUX_SOCKET,
  MOBIUS_DATA_PATH,
  DB_PATH: process.env.DB_PATH || path.join(MOBIUS_DATA_PATH, 'mobuis.db'),
  MODEL_ACCESS_PATH,
  CORE_DATA_PATH,
  BACKEND_WORKER_LOG_DIR,
  // JWT_SECRET 必须通过环境变量设置，禁止使用默认值以防 token 伪造。
  // 在 .env 中设置：JWT_SECRET=<随机生成的长字符串>
  // 生成命令：node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
  JWT_SECRET: (() => {
    const secret = process.env.JWT_SECRET;
    if (!secret || secret.startsWith('change-me')) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error('[config] JWT_SECRET 未设置或仍为占位符，生产环境拒绝启动。请在 .env 中配置随机强密钥。');
      }
      console.warn('[config] ⚠️  JWT_SECRET 未设置，将使用临时随机值（每次重启会失效，请尽快在 .env 中配置）。');
      return require('crypto').randomBytes(32).toString('hex');
    }
    return secret;
  })(),
  // 默认关闭密码校验; 设为 'true' 可重新启用密码登录
  ENABLE_PASSWORD_LOGIN: process.env.ENABLE_PASSWORD_LOGIN === 'true',
  // ===== 登录层 (backend/auth) =====
  // 实现由 USE_CLOUD_USER_DATABASE_IMPL 选择: local 走本地 bcrypt, 外部实现负责外部认证;
  // 管理员永远本地鉴权; 本地表不变, Mobius 自签 JWT 不变, 外部 token 不出后端.
  // 三道闸: boot_utils.py RUNTIME_SETTINGS + ecosystem.config.js envKeys + 这里.
  // Login layer. USE_CLOUD_USER_DATABASE_IMPL selects the implementation: local uses bcrypt on
  // users.password_hash; external implementations verify outside. Admins always stay local;
  // local tables and the Mobius-signed JWT never change, and external tokens stay server-side.
  AUTH: (() => {
    const enabled = process.env.USE_CLOUD_USER_DATABASE_ENABLE === 'true';
    const selectedImpl = String(process.env.USE_CLOUD_USER_DATABASE_IMPL || 'local').trim().toLowerCase();
    const impl = enabled ? selectedImpl : 'local';
    const rawMode = (process.env.USE_CLOUD_USER_DATABASE_MODE || 'whitelist').trim().toLowerCase();
    const mode = rawMode === 'blacklist' || rawMode === 'backlist' ? 'blacklist' : 'whitelist';
    const rawUserMode = String(process.env.USE_CLOUD_USER_DATABASE_USER_MODE || '').trim().toLowerCase();
    if (rawUserMode && rawUserMode !== 'only-guest' && rawUserMode !== 'normal') {
      console.warn(`[config] 未识别的 USE_CLOUD_USER_DATABASE_USER_MODE="${rawUserMode}"，未启用 only-guest 门禁`);
    }
    const num = (name, fallback) => {
      const n = Number.parseInt(process.env[name] || '', 10);
      return Number.isFinite(n) && n >= 0 ? n : fallback;
    };
    return {
      impl,
      mode,
      userMode: rawUserMode === 'only-guest' ? 'only-guest' : '',
      // 外部封禁缓存: 按用户 TTL, 过期后后台刷新; 刷新失败沿用旧值 (open) 或拒绝 (closed).
      externalCacheTtlMs: num('AUTH_EXTERNAL_CACHE_TTL_MS', 5 * 60_000),
      externalRefreshTimeoutMs: num('AUTH_EXTERNAL_REFRESH_TIMEOUT_MS', 2_000),
      externalNegativeCacheMs: num('AUTH_EXTERNAL_NEGATIVE_CACHE_MS', 30_000),
      externalOnError: process.env.AUTH_EXTERNAL_ON_ERROR === 'closed' ? 'closed' : 'open',
    };
  })(),
  // VSCode Web (code-server) 基础 URL, 例: http://localhost:8443. 留空则前端不展示"在 VSCode 打开"按钮.
  VSCODE_WEB_URL: process.env.VSCODE_WEB_URL || '',
  // SSH local-forward 入口: MOBIUS_SSH_URL 是用户 PC 可访问的 host:port, MOBIUS_SSH_PORT 是服务端监听端口。
  // 443 被显式禁用, 避免和 HTTPS 网关语义混淆。
  MOBIUS_SSH_PORT,
  MOBIUS_SSH_URL,
  MOBIUS_SSH_FORWARD_USER,
  MOBIUS_SSH_FORWARD_DIR,
  MOBIUS_SSH_PRIVATE_KEY_PATH,
  parseMobiusSshPort,
  UPLOAD_DIR: path.join(__dirname, '..', 'uploads'),
  PUBLIC_DIR: path.join(__dirname, '..', 'public'),
  TURNS_SUMMARY_DIR: process.env.TURNS_SUMMARY_DIR || path.join(MOBIUS_DATA_PATH, 'turn-summaries'),

  // Branding: 顶部 Logo / 系统名称 / Tab 标题. 由 .env 控制, 不可前端修改.
  BRANDING,

  // 新建 Session 可选模型: 前端传短键(opus/codex), 后端映射到完整 model id.
  // backend 由 model id 派生, 旧 Claude session 不需要改 DB schema.
  MODEL_OPTIONS,
  MODELS,
  LEGACY_MODEL_KEY_ALIASES,
  DEFAULT_MODEL_KEY,
  DEFAULT_AGENT_BACKEND,
  modelKeyFor,
  backendNameForModel,

  WORKSPACE_ROOT,
  workDirFor,

  // 拓展系统: APP_DIR = TEST_ROOT (mobius 源码所在仓库根). 特殊拓展项目的 bind_path
  // 锁死指向这里, 不启用 worktree / research. 拓展代码扫描 mobius/extension/*/,
  // 拓展数据落到 CORE_DATA_PATH/extension/<name>/ (handler 唯一可写区).
  APP_DIR: TEST_ROOT,
  // 隐藏工作缓存目录名 (.imac / .mobius). 后端组装 <root>/<HIDDEN_FOLDER_NAME>/... 路径时统一用它.
  HIDDEN_FOLDER_NAME,
  EXTENSION_ROOT: path.join(TEST_ROOT, 'mobius', 'extension'),
  EXTENSION_DATA_ROOT: path.join(CORE_DATA_PATH, 'extension'),
  // upsert 拓展项目时挂的"系统"用户; 由 extension-registry 在启动时 INSERT OR IGNORE.
  // 'system' 是保留 username (登录名 / URL 段 / 路径); 它的 users.id 是下面固定 uuid.
  EXTENSION_SYSTEM_USER_ID: 'system',
  // 保留账号 system 的固定 uuid 主键: 各部署一致, 不随机器变.
  EXTENSION_SYSTEM_USER_UUID: require('../scripts/lib/user-uuid-migration.cjs').SYSTEM_USER_UUID,
  // /api/ext 调用限制
  EXTENSION_HANDLER_TIMEOUT_MS: 30_000,
  EXTENSION_HANDLER_MAX_RESULT_BYTES: 5 * 1024 * 1024,
  EXTENSION_HANDLER_MAX_PAYLOAD_BYTES: 1 * 1024 * 1024,
  EXTENSION_INVOKE_RATE_PER_SEC: 5,
  // 消息推送钩子: 消息管线产生新消息时, 给"未在线(无 SSE)"的目标用户调扩展 notify_user
  // (经 JPush 远程推送). 默认开; 设 MOBIUS_EXT_PUSH_ENABLED=0 可整体关闭.
  EXT_PUSH_ENABLED: process.env.MOBIUS_EXT_PUSH_ENABLED !== '0',
  // 负责推送的扩展 name (其 handler 实现 notify_user). 默认 momo-mobile.
  EXT_PUSH_EXTENSION_NAME: process.env.MOBIUS_EXT_PUSH_EXTENSION_NAME || 'momo-mobile',
  // 桌面端/移动端 Release 同步器: 从该 GitHub 仓库拉取最新 Release 资产并落到 /mobile-builds/.
  // 三道闸: boot_utils.RUNTIME_SETTINGS + ecosystem.config.js envKeys + 这里.
  MOBIUS_MOBILE_SYNC_REPO: String(process.env.MOBIUS_MOBILE_SYNC_REPO || '').trim(),
  GITHUB_TOKEN_DESKTOP: String(process.env.GITHUB_TOKEN_DESKTOP || '').trim(),

  // forgotten-flag-scanner 检测到 "agent 停工但 running.flag 未删" 时, 自动发给
  // 该 session 的默认提醒文案 (单一真相源). 项目可在设置里用 forgotten_flag_message
  // 覆盖; 前端把本文案预填进输入框, 清空保存 → 存 NULL → scanner 仍回退到这里.
  DEFAULT_FORGOTTEN_FLAG_MESSAGE,
  LEGACY_FORGOTTEN_FLAG_MESSAGES,
  normalizeForgottenFlagMessage,
  DEFAULT_FORGOTTEN_FLAG_ISSUE_INTERVAL_MINUTES: 10,
  DEFAULT_FORGOTTEN_FLAG_RESEARCH_INTERVAL_MINUTES: 30,
  DEFAULT_FORGOTTEN_FLAG_ISSUE_BACKOFF: 2,
  DEFAULT_FORGOTTEN_FLAG_RESEARCH_BACKOFF: 5,
  DEFAULT_FORGOTTEN_FLAG_ISSUE_PATIENCE: 3,
  DEFAULT_FORGOTTEN_FLAG_RESEARCH_PATIENCE: 5,
  FORGOTTEN_FLAG_ISSUE_INTERVAL_MINUTES_MIN: 1,
  FORGOTTEN_FLAG_RESEARCH_INTERVAL_MINUTES_MIN: 30,
  FORGOTTEN_FLAG_INTERVAL_MINUTES_MAX: 7 * 24 * 60,
  FORGOTTEN_FLAG_BACKOFF_MIN: 1,
  FORGOTTEN_FLAG_BACKOFF_MAX: 100,
  FORGOTTEN_FLAG_PATIENCE_MIN: 1,
  FORGOTTEN_FLAG_PATIENCE_MAX: 1000,

  // 黑客帝国数字雨 · token 中转代理 (mobius-system-tokenproxy).
  TOKEN_PROXY_HOST,
  TOKEN_PROXY_PORT,
  TOKEN_PROXY_BASE_URL,

  // 用户隔离模式 (消费见 backend/services/user-isolation/).
  USER_ISOLATION_METHOD,
  USER_ISOLATION_DOCKER_IMAGE,
  CONTAINER_NAME_PREFIX,

  TEST_ROOT,
};
