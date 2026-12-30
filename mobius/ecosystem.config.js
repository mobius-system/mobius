const path = require('path');

const mobiusDir = __dirname;
const entrypoint = process.env.MOBIUS_PM2_ENTRYPOINT || path.join(mobiusDir, 'pm2-entrypoint.js');
const instances = process.env.MOBIUS_PM2_INSTANCES || '1';
const tsxHook = process.env.MOBIUS_TSX_HOOK || `tsx/cjs`;
const LOG_DIR = process.env.MOBIUS_LOG_DIR || '/data/logs';

const envKeys = [
  'APP_DIR',
  'AIMUX_VERSION',
  'TUI_INSTALLER_VER',
  'MOBIUS_PM2_MAX_MEMORY',
  'MOBIUS_HIDDEN_FOLDER_NAME',
  'MOBIUS_PORT',
  'VITE_PORT',
  'VITE_HOST',
  'VITE_ALLOWED_HOSTS',
  'VITE_API_TARGET',
  'VITE_HMR_PROTOCOL',
  'VITE_HMR_CLIENT_PORT',
  'CODE_SERVER_PORT',
  'MOBIUS_SSH_PORT',
  'MOBIUS_SSH_URL',
  'MOBIUS_SSH_FORWARD_USER',
  'MOBIUS_SSH_FORWARD_DIR',
  'MOBIUS_SSH_PRIVATE_KEY_PATH',
  'MOBIUS_SSH_KEY_PATH',
  'CODE_SERVER_BIND',
  'CODE_SERVER_CWD',
  'VSCODE_WEB_URL',
  'CS_BIN',
  'CODE_SERVER_DATA_ROOT',
  'CS_DATA_ROOT',
  'CS_EXT_ROOT',
  'DB_PATH',
  'MOBIUS_DATA_PATH',
  'MODEL_ACCESS_PATH',
  'CORE_DATA_PATH',
  'JWT_SECRET',
  'ENABLE_PASSWORD_LOGIN',
  'NON_ADMIN_USER_MODEL_PROVIDER',
  'USE_CLOUD_USER_DATABASE_ENABLE',
  'USE_CLOUD_USER_DATABASE_IMPL',
  'USE_CLOUD_USER_DATABASE_MODE',
  'USE_CLOUD_USER_DATABASE_USER_MODE',
  'USE_CLOUD_USER_DATABASE_REDIRECT_ORIGIN',
  'USE_CLOUD_USER_DATABASE_NUTSHELL_AI_PARTNER_KEY',
  'AUTH_EXTERNAL_CACHE_TTL_MS',
  'AUTH_EXTERNAL_REFRESH_TIMEOUT_MS',
  'AUTH_EXTERNAL_NEGATIVE_CACHE_MS',
  'AUTH_EXTERNAL_ON_ERROR',
  'WORKSPACE_ROOT',
  'TURNS_SUMMARY_DIR',
  'CODEX_HOME',
  'MOBIUS_DEBUG_ENV_FILE',
  'MOBIUS_SKILLS_PROXY',
  'MOBIUS_SKILLS_NO_PROXY',
  'MOBIUS_AGENT_TMUX_SOCKET',
  'MOBIUS_TMUX_AGENT_INACTIVE_MS',
  'MOBIUS_TMUX_AGENT_CLEANUP_INTERVAL_MS',
  'MOBIUS_TMUX_AGENT_CLEANUP_FIRST_DELAY_MS',
  'CS_PORT_BASE',
  'CS_POOL_MAX',
  'CS_IDLE_TIMEOUT_MIN',
  'CS_MAX_PER_USER',
  'CS_MAX_TOTAL',
  'CS_READY_TIMEOUT_MS',
  'MOBIUS_BOOTSTRAP_USERS',
  'NPM_REGISTRY',
  'MOBIUS_OTHER_VERSION_HASH',
  'MOBIUS_OTHER_VERSION_WORKTREE',
  'AIMUX_BRIDGE_HOST',
  'AIMUX_BRIDGE_PORT',
  'AIMUX_BRIDGE_RUNTIME',
  'MOBIUS_LOG_DIR',
  'MOBIUS_TOKEN_PROXY_HOST',
  'MOBIUS_TOKEN_PROXY_PORT',
  'MOBIUS_MOBILE_SYNC_REPO',
  'GITHUB_TOKEN_DESKTOP',
  'MOBIUS_DESKTOP_SYNC_ENABLED',
  'USER_ISOLATION_METHOD',
  'USER_ISOLATION_DOCKER_IMAGE',
  'CONTAINER_NAME_PREFIX',
];

/*
 * 各登录实现的专属配置项由其 impl 模块自行读取; 这里按前缀统一转发, 共享文件不枚举具体实现名.
 * Provider-specific settings are read by each impl module; forward them by prefix here.
 */
for (const key of Object.keys(process.env)) {
  if ((key.startsWith('USE_CLOUD_') || key.startsWith('MOBIUS_')) && !envKeys.includes(key)) {
    envKeys.push(key);
  }
}

const inheritedEnv = {};
for (const key of envKeys) {
  if (process.env[key] !== undefined) inheritedEnv[key] = process.env[key];
}

module.exports = {
  apps: [
    {
      name: 'mobius-system',
      cwd: mobiusDir,
      script: entrypoint,
      interpreter_args: `--require ${tsxHook}`,
      exec_mode: 'cluster',
      instances,
      autorestart: true,
      kill_timeout: 8000,
      listen_timeout: 10000,
      max_memory_restart: process.env.MOBIUS_PM2_MAX_MEMORY || '1G',
      out_file: path.join(LOG_DIR, 'mobius-server.log'),
      error_file: path.join(LOG_DIR, 'mobius-server-error.log'),
      merge_logs: true,
      env: {
        NODE_ENV: 'production',
        MOBIUS_EXT_UPLOAD_MAX_MB: '500',
        ...inheritedEnv,
      },
    },
    {
      name: 'mobius-system-bridge',
      cwd: mobiusDir,
      script: path.join(mobiusDir, '.venv-aimux', 'bin', 'aimux'),
      args: `bridge deploy --host ${process.env.AIMUX_BRIDGE_HOST || '127.0.0.1'} --port ${process.env.AIMUX_BRIDGE_PORT || '33315'}`,
      interpreter: 'none',
      exec_mode: 'fork',
      autorestart: true,
      kill_timeout: 5000,
      max_memory_restart: '256M',
      out_file: path.join(LOG_DIR, 'mobius-bridge.log'),
      error_file: path.join(LOG_DIR, 'mobius-bridge-error.log'),
      merge_logs: true,
      env: {
        ...inheritedEnv,
      },
    },
    {
      name: 'mobius-system-tokenproxy',
      cwd: mobiusDir,
      script: path.join(mobiusDir, 'backend', 'token-proxy', 'entry.js'),
      interpreter_args: `--require ${tsxHook}`,
      exec_mode: 'fork',
      instances: '1',
      autorestart: true,
      kill_timeout: 5000,
      // 中转代理要原样缓冲整份请求体（截图类会话单条 10~20MB，实测 3~4 倍放大），
      // 256M 会在并发时被 pm2 杀掉并掐断在途模型流，故留足余量。
      // The proxy buffers whole request bodies (10-20MB for screenshot sessions, ~3-4x footprint),
      // so 256M got the process killed mid-stream; keep generous headroom.
      max_memory_restart: '700M',
      out_file: path.join(LOG_DIR, 'mobius-token-proxy.log'),
      error_file: path.join(LOG_DIR, 'mobius-token-proxy-error.log'),
      merge_logs: true,
      env: {
        NODE_ENV: 'production',
        ...inheritedEnv,
      },
    },
  ],
};
