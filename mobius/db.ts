/**
 * db.ts — DB 层 (现在是主栈, 不再"实验").
 *
 * 主 SQLite 在 <repo-root>/data/mobius.db (v1.9 起从旧 gateway/data/ 提升到根).
 * 共享 users / projects / issues 与 sessions_v2 / messages_v2 并存.
 */
import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import {
  APP_DIR,
  DB_PATH,
  EXTENSION_SYSTEM_USER_ID,
  EXTENSION_SYSTEM_USER_UUID,
  DEFAULT_FORGOTTEN_FLAG_ISSUE_INTERVAL_MINUTES,
  DEFAULT_FORGOTTEN_FLAG_RESEARCH_INTERVAL_MINUTES,
  DEFAULT_FORGOTTEN_FLAG_ISSUE_BACKOFF,
  DEFAULT_FORGOTTEN_FLAG_RESEARCH_BACKOFF,
  DEFAULT_FORGOTTEN_FLAG_ISSUE_PATIENCE,
  DEFAULT_FORGOTTEN_FLAG_RESEARCH_PATIENCE,
  LEGACY_FORGOTTEN_FLAG_MESSAGES,
  normalizeForgottenFlagMessage,
} from './backend/config';

console.log(`[mobius/db] using shared SQLite at: ${DB_PATH}`);

// 容器/新机首次启动时 DB_PATH 的父目录(如 /data)可能尚未创建,
// better-sqlite3 不会自动建目录, 否则报 "Cannot open database because the directory does not exist"。
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db: Database.Database = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
const configuredBusyTimeout = Number.parseInt(process.env.MOBIUS_DB_BUSY_TIMEOUT_MS || '5000', 10);
const busyTimeoutMs = Number.isFinite(configuredBusyTimeout)
  ? Math.max(100, Math.min(configuredBusyTimeout, 60_000))
  : 5000;
db.pragma(`busy_timeout = ${busyTimeoutMs}`);

// ===== 共享表 bootstrap (transfer.md 阻塞 #1) =====
// 空库(新机/容器)自建 users/projects/issues/sessions/messages/skills 等"共享表";
// 全部 IF NOT EXISTS, 对存量库是 no-op。必须在 researches/迁移函数之前执行
// (那些迁移会 ALTER issues/projects, 前提是表已存在)。
(function bootstrapSharedSchema() {
  const schemaPath = path.join(__dirname, 'schema.sql');
  const sql = fs.readFileSync(schemaPath, 'utf8');
  db.exec(sql);
  console.log('[mobius/db] ✅ schema.sql bootstrap 完成 (共享表已就位)');
})();

// ===== 共享 users 表轻量迁移: 员工账号软删除 =====
// 历史项目 / Session / 消息都引用 users.id, 直接硬删会破坏外键和审计链路。
// deleted_at 非空表示账号不可登录, 管理员列表默认不显示, 历史数据仍保留。
function migrateUsersDeletedAt() {
  try {
    const cols = db.prepare('PRAGMA table_info(users)').all().map((c: any) => c.name);
    if (!cols.includes('deleted_at')) {
      db.exec('ALTER TABLE users ADD COLUMN deleted_at TEXT');
      console.log('[mobius/db] migrate: users.deleted_at 已加 (NULL=启用, 非空=已删除)');
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_users_deleted_at ON users(deleted_at)');
  } catch (e) {
    console.warn('[mobius/db] ⚠️  users deleted_at 迁移失败:', e.message);
  }
}
migrateUsersDeletedAt();

// ===== 会话版本号: 改密即吊销已签发的 JWT =====
// JWT 里带 tv (token_version); 鉴权时与库里比对, 不一致即视为失效.
// 改密 (自己改或被管理员重置) 时递增, 该账号此前签发的所有令牌立刻作废, 包括终端/IDE 的长期连接.
function migrateUsersTokenVersion() {
  try {
    const cols = db.prepare('PRAGMA table_info(users)').all().map((c: any) => c.name);
    if (!cols.includes('token_version')) {
      db.exec('ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0');
      console.log('[mobius/db] migrate: users.token_version 已加 (改密即吊销 JWT)');
    }
  } catch (e) {
    console.warn('[mobius/db] ⚠️  users.token_version 迁移失败:', e.message);
  }
}
migrateUsersTokenVersion();

// ===== users 主键: 用户名 → uuid, 新增 username 列 =====
// id 只做身份 (外键 / JWT / 审计); 登录名 / URL 段 / 磁盘路径一律用 username.
// 一次性重建 users 表并把所有关系引用改写成 uuid; 逻辑在 scripts/lib/user-uuid-migration.cjs,
// 与 scripts/migrate-user-uuid.js (手动 dry-run / 备份) 共用. 失败即抛错阻止启动: 半迁移状态不能带病运行.
// users.id becomes a uuid used only as identity; login, URL segments and paths use username.
// One-off rebuild plus rewrite of every relational reference; shared with the manual script.
// A failure aborts boot on purpose: a half-migrated users table must not serve traffic.
function migrateUsersUuid() {
  const { migrate } = require('./scripts/lib/user-uuid-migration.cjs') as typeof import('./scripts/lib/user-uuid-migration.cjs');
  const result = migrate(db, {
    systemUuid: EXTENSION_SYSTEM_USER_UUID,
    log: (line: string) => console.log(`[mobius/db] ${line}`),
  });
  if (result.migrated) {
    console.log(`[mobius/db] migrate: users.id → uuid, users.username 已加 (${result.users} 用户, 所有旧 JWT 已作废, 全员需重登)`);
  }
}
migrateUsersUuid();

// 保留账号 system 的种子 (固定 uuid + username 'system'). 新库 / 存量库都在迁移之后走这里.
// Seed the reserved "system" account (fixed uuid, username "system") after the migration on every database.
function ensureReservedSystemUser() {
  db.prepare(`
    INSERT OR IGNORE INTO users (id, username, display_name, password_hash, role, work_dir, group_id)
    VALUES (?, ?, ?, '', 'admin', ?, 'default')
  `).run(EXTENSION_SYSTEM_USER_UUID, EXTENSION_SYSTEM_USER_ID, '系统(拓展)', '/__extension_system__');
}
// ===== 用户群组轻量迁移 =====
// 第一版群组只作为员工组织分类, 不参与权限判定。存量用户统一挂到"默认组"。
function migrateUserGroups() {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS user_groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        description TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      INSERT OR IGNORE INTO user_groups (id, name, description)
      VALUES ('default', '默认组', '未指定群组的员工默认归属');
    `);
    const cols = db.prepare('PRAGMA table_info(users)').all().map((c: any) => c.name);
    if (!cols.includes('group_id')) {
      db.exec(`ALTER TABLE users ADD COLUMN group_id TEXT DEFAULT 'default'`);
      console.log('[mobius/db] migrate: users.group_id 已加 (默认组)');
    }
    db.exec(`
      UPDATE users
      SET group_id = 'default'
      WHERE group_id IS NULL OR group_id = '';
      CREATE INDEX IF NOT EXISTS idx_users_group_id ON users(group_id);
    `);
  } catch (e) {
    console.warn('[mobius/db] ⚠️  user_groups 迁移失败:', e.message);
  }
}
migrateUserGroups();

// 群组就位后再种 system 账号 (它挂 'default' 组).
// Seed the reserved system account only after the default group exists.
ensureReservedSystemUser();

// ===== users: 外部登录层用到的列 + 本地封禁表 =====
// auth_subject = 外部账号 id (与 users.id 相同; 管理员和 local 模式下为空);
// auth_email = 该行绑定的外部登录名 (密码授权首选). 封禁在外部不存在, 由本地表 user_bans 管理.
// Columns used by the login layer. auth_subject equals users.id (empty for admins and in local mode);
// auth_email is the external login. Bans exist only locally, in the user_bans table.
function migrateUsersAuthSubject() {
  const cols = db.prepare('PRAGMA table_info(users)').all().map((c: any) => c.name);
  const add = (name: string, ddl: string) => {
    if (!cols.includes(name)) { db.exec(`ALTER TABLE users ADD COLUMN ${name} ${ddl}`); console.log(`[mobius/db] migrate: users.${name} 已加`); }
  };
  add('auth_subject', 'TEXT');
  add('auth_email', 'TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_auth_subject ON users(auth_subject) WHERE auth_subject IS NOT NULL');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_auth_email ON users(auth_email) WHERE auth_email IS NOT NULL');
  require('./backend/repositories/user-bans').ensureUserBansTable();
  db.exec(`CREATE TABLE IF NOT EXISTS cloud_user_access (
    subject TEXT PRIMARY KEY,
    phone_suffix TEXT,
    requested_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    approved_at TEXT,
    approved_by TEXT
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS user_username_aliases (
    username TEXT PRIMARY KEY COLLATE NOCASE,
    user_id TEXT NOT NULL REFERENCES users(id)
  )`);
}
migrateUsersAuthSubject();

// ===== 员工多群组 + 项目组成员关系 =====
// 保留 users.group_id 作为主群组兼容投影；真实多群组关系写入关联表。
function migrateEmployeeAndProjectMemberships() {
  try {
    const migrate = db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS user_group_memberships (
          user_id TEXT NOT NULL,
          group_id TEXT NOT NULL,
          is_primary INTEGER NOT NULL DEFAULT 0,
          created_by TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          PRIMARY KEY (user_id, group_id),
          FOREIGN KEY (user_id) REFERENCES users(id),
          FOREIGN KEY (group_id) REFERENCES user_groups(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_user_group_memberships_group
          ON user_group_memberships(group_id, user_id);
        CREATE TABLE IF NOT EXISTS project_memberships (
          project_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          role TEXT NOT NULL CHECK(role IN ('owner','manager','member','viewer')),
          created_by TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          PRIMARY KEY (project_id, user_id),
          FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
          FOREIGN KEY (user_id) REFERENCES users(id)
        );
        CREATE INDEX IF NOT EXISTS idx_project_memberships_user
          ON project_memberships(user_id, project_id);
      `);
      db.exec(`
        INSERT OR IGNORE INTO user_group_memberships (user_id, group_id, is_primary, created_by)
        SELECT u.id,
               CASE WHEN g.id IS NULL THEN 'default' ELSE u.group_id END,
               1,
               u.id
        FROM users u
        LEFT JOIN user_groups g ON g.id = u.group_id;

        INSERT OR IGNORE INTO project_memberships (project_id, user_id, role, created_by)
        SELECT p.id, p.created_by, 'owner', p.created_by
        FROM projects p
        JOIN users u ON u.id = p.created_by
        -- system 只是拓展项目 URL 的命名空间占位, 不能作为项目所有者, 不为其回填成员行.
        WHERE p.created_by <> 'system';
      `);
    });
    migrate();
  } catch (e) {
    console.warn('[mobius/db] ⚠️  membership 迁移失败:', (e as Error).message);
  }
}
migrateEmployeeAndProjectMemberships();

// ===== 用户隔离重构: 统一系统/项目角色 =====
// SQLite 无法直接修改 CHECK 约束；存量库通过一次表重建把旧 manager/member 映射为
// developer，并保留 owner 行兼容旧前端。none 是显式拒绝，未有记录仍由 access-control
// 按项目类型计算默认角色。
function migrateIsolationRoleModel() {
  try {
    const userSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'").get() as any)?.sql || '';
    if (userSql.includes("CHECK(role IN ('admin','user'))")) {
      db.prepare("UPDATE users SET role = 'user' WHERE role <> 'admin'").run();
    } else {
      db.pragma('foreign_keys = OFF');
      db.transaction(() => {
        db.exec(`CREATE TABLE users__isolation_role (
          id TEXT PRIMARY KEY, display_name TEXT NOT NULL, password_hash TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('admin','user')),
          work_dir TEXT NOT NULL, group_id TEXT DEFAULT 'default', deleted_at TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          FOREIGN KEY (group_id) REFERENCES user_groups(id) ON DELETE SET NULL
        )`);
        db.exec("INSERT INTO users__isolation_role (id,display_name,password_hash,role,work_dir,group_id,deleted_at,created_at) SELECT id,display_name,password_hash,CASE WHEN role='admin' THEN 'admin' ELSE 'user' END,work_dir,group_id,deleted_at,created_at FROM users");
        db.exec('DROP TABLE users');
        db.exec('ALTER TABLE users__isolation_role RENAME TO users');
      })();
      db.pragma('foreign_keys = ON');
    }

    const membershipSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='project_memberships'").get() as any)?.sql || '';
    if (!membershipSql.includes("'none'")) {
      db.pragma('foreign_keys = OFF');
      db.transaction(() => {
        db.exec(`CREATE TABLE project_memberships__isolation_role (
          project_id TEXT NOT NULL, user_id TEXT NOT NULL,
          role TEXT NOT NULL CHECK(role IN ('owner','developer','viewer','none')),
          created_by TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          PRIMARY KEY (project_id, user_id),
          FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
          FOREIGN KEY (user_id) REFERENCES users(id)
        )`);
        db.exec("INSERT INTO project_memberships__isolation_role (project_id,user_id,role,created_by,created_at,updated_at) SELECT project_id,user_id,CASE WHEN role IN ('manager','member') THEN 'developer' WHEN role IN ('owner','viewer') THEN role ELSE 'none' END,created_by,created_at,updated_at FROM project_memberships");
        db.exec('DROP TABLE project_memberships');
        db.exec('ALTER TABLE project_memberships__isolation_role RENAME TO project_memberships');
        db.exec('CREATE INDEX IF NOT EXISTS idx_project_memberships_user ON project_memberships(user_id, project_id)');
      })();
      db.pragma('foreign_keys = ON');
    }
    // projects.created_by 是唯一 owner 真相；历史库中其它 owner 行降为 viewer。
    db.exec(`UPDATE project_memberships
             SET role = 'viewer', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
             WHERE role = 'owner'
               AND user_id <> (SELECT created_by FROM projects WHERE projects.id = project_memberships.project_id)`);
  } catch (e) {
    console.warn('[mobius/db] isolation role migration failed:', (e as Error).message);
  }
}
migrateIsolationRoleModel();

// ===== 群组项目可见性 (受限群组) =====
// 管理员可把某群组(如"试用组")设为"受限": 该组成员默认只能看到 ①自己创建的项目
// ②自己被加为项目成员的项目 ③管理员在此显式授权的项目; 其余(含公开项目)一律不可见.
// project_visibility_mode: 'default'(标准, 不受限) | 'restricted'(受限).
// group_visible_projects: 受限组显式授权可见的项目白名单 (group↔project).
function migrateGroupProjectVisibility() {
  try {
    const cols = db.prepare('PRAGMA table_info(user_groups)').all().map((c: any) => c.name);
    if (!cols.includes('project_visibility_mode')) {
      db.exec(`ALTER TABLE user_groups ADD COLUMN project_visibility_mode TEXT NOT NULL DEFAULT 'default'`);
      console.log('[mobius/db] migrate: user_groups.project_visibility_mode 已加');
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS group_visible_projects (
        group_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        PRIMARY KEY (group_id, project_id),
        FOREIGN KEY (group_id) REFERENCES user_groups(id) ON DELETE CASCADE,
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_group_visible_projects_group
        ON group_visible_projects(group_id);
      CREATE INDEX IF NOT EXISTS idx_group_visible_projects_project
        ON group_visible_projects(project_id);
    `);
  } catch (e) {
    console.warn('[mobius/db] ⚠️  group project visibility 迁移失败:', (e as Error).message);
  }
}
migrateGroupProjectVisibility();

// ===== allowlist 可见性 → 项目成员 (私有/公开两档简化) =====
// 项目可见性从 4 档(仅自己/同组/公开/指定用户) 简化为 2 档(私有/公开).
// 原"指定用户(allowlist)"可见的项目: 把名单内用户迁移为项目成员(访客 viewer, 只读),
// 项目本身转为"私有"——成员(含这些访客 + 创建者) 才能看到. 不丢失任何已授权的读取关系.
// team(同组) 项目当前为 0, 无需处理; 若将来出现, normalizeProjectVisibility 会回落为 private.
function migrateAllowlistToMembership() {
  try {
    const migrate = db.transaction(() => {
      db.exec(`
        INSERT OR IGNORE INTO project_memberships (project_id, user_id, role, created_by)
        SELECT r.resource_id, r.subject_id, 'viewer', NULL
        FROM resource_acl_entries r
        JOIN projects p ON p.id = r.resource_id
        JOIN users u ON u.id = r.subject_id
        WHERE r.resource_type = 'project' AND r.effect = 'allow' AND r.subject_type = 'user';
      `);
      db.exec(`
        UPDATE projects SET visibility = 'private' WHERE visibility = 'allowlist';
      `);
    });
    migrate();
  } catch (e) {
    console.warn('[mobius/db] ⚠️  allowlist→membership 迁移失败:', (e as Error).message);
  }
}
migrateAllowlistToMembership();

// ===== researches: 与 issues 并列的项目级研究对象 =====
db.exec(`
  CREATE TABLE IF NOT EXISTS researches (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','completed')),
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    last_active TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    message_count INTEGER NOT NULL DEFAULT 0,
    pinned INTEGER NOT NULL DEFAULT 0,
    visibility TEXT NOT NULL DEFAULT 'inherit' CHECK(visibility IN ('inherit','private','team','public','allowlist')),
    FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
    FOREIGN KEY (created_by) REFERENCES users(id)
  );
`);

// ===== 资源访问控制 =====
// 老项目迁移成 public, 新建项目由 POST /api/projects 显式写入默认 private.
function migrateResourceAccessControl() {
  try {
    const projectCols = db.prepare('PRAGMA table_info(projects)').all().map((c: any) => c.name);
    if (!projectCols.includes('visibility')) {
      db.exec("ALTER TABLE projects ADD COLUMN visibility TEXT NOT NULL DEFAULT 'private'");
      console.log("[mobius/db] migrate: projects.visibility 已加 (存量默认 public)");
    }
    const issueCols = db.prepare('PRAGMA table_info(issues)').all().map((c: any) => c.name);
    if (!issueCols.includes('visibility')) {
      db.exec("ALTER TABLE issues ADD COLUMN visibility TEXT NOT NULL DEFAULT 'inherit'");
      console.log("[mobius/db] migrate: issues.visibility 已加 (默认继承项目)");
    }
    const researchCols = db.prepare('PRAGMA table_info(researches)').all().map((c: any) => c.name);
    if (!researchCols.includes('visibility')) {
      db.exec("ALTER TABLE researches ADD COLUMN visibility TEXT NOT NULL DEFAULT 'inherit'");
      console.log("[mobius/db] migrate: researches.visibility 已加 (默认继承项目)");
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS resource_policies (
        resource_type TEXT NOT NULL CHECK(resource_type IN ('project','issue','research','session','skill','memory')),
        resource_id TEXT NOT NULL,
        visibility TEXT NOT NULL CHECK(visibility IN ('inherit','private','team','public','allowlist')),
        created_by TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        PRIMARY KEY (resource_type, resource_id)
      );
      CREATE TABLE IF NOT EXISTS resource_acl_entries (
        resource_type TEXT NOT NULL CHECK(resource_type IN ('project','issue','research','session','skill','memory')),
        resource_id TEXT NOT NULL,
        subject_type TEXT NOT NULL CHECK(subject_type IN ('user','group')),
        subject_id TEXT NOT NULL,
        effect TEXT NOT NULL CHECK(effect IN ('allow')),
        capabilities TEXT NOT NULL DEFAULT '["read"]',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        PRIMARY KEY (resource_type, resource_id, subject_type, subject_id, effect)
      );
      CREATE INDEX IF NOT EXISTS idx_resource_acl_subject ON resource_acl_entries(subject_type, subject_id);
      CREATE TABLE IF NOT EXISTS user_resource_hides (
        user_id TEXT NOT NULL,
        resource_type TEXT NOT NULL CHECK(resource_type IN ('project','issue','research','session','skill','memory')),
        resource_id TEXT NOT NULL,
        hidden_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        PRIMARY KEY (user_id, resource_type, resource_id),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_user_resource_hides_resource ON user_resource_hides(resource_type, resource_id);
    `);
  } catch (e) {
    console.warn('[mobius/db] ⚠️  resource access control 迁移失败:', e.message);
  }
}
migrateResourceAccessControl();

// ===== 用户隔离策略 v3: 写权限开关 / 视图偏好 / 屏蔽名单 / admin 审计 =====
function migrateUserIsolationV3Schema() {
  try {
    const projectCols = db.prepare('PRAGMA table_info(projects)').all().map((c: any) => c.name);
    if (!projectCols.includes('can_post_issue')) {
      db.exec('ALTER TABLE projects ADD COLUMN can_post_issue INTEGER NOT NULL DEFAULT 0');
      console.log('[mobius/db] migrate: projects.can_post_issue 已加 (默认关闭)');
    }
    if (!projectCols.includes('can_run_session')) {
      db.exec('ALTER TABLE projects ADD COLUMN can_run_session INTEGER NOT NULL DEFAULT 0');
      console.log('[mobius/db] migrate: projects.can_run_session 已加 (默认关闭)');
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS user_view_prefs (
        user_id TEXT PRIMARY KEY,
        hide_others_projects INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS user_muted_projects (
        user_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        muted_at TEXT NOT NULL,
        PRIMARY KEY (user_id, project_id)
      );
      CREATE INDEX IF NOT EXISTS idx_muted_user ON user_muted_projects(user_id, muted_at DESC);
      CREATE TABLE IF NOT EXISTS admin_audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        admin_id TEXT NOT NULL,
        action TEXT NOT NULL,
        resource_type TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        occurred_at TEXT NOT NULL
      );
    `);
  } catch (e) {
    console.warn('[mobius/db] ⚠️  user isolation v3 迁移失败:', e.message);
  }
}
migrateUserIsolationV3Schema();

db.exec(`
  CREATE TABLE IF NOT EXISTS remote_device_names (
    user_id TEXT NOT NULL,
    device_key TEXT NOT NULL,
    display_name TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (user_id, device_key),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );
`);

// ===== sessions_v2: 实验栈专属会话表 =====
// 字段语义跟生产 sessions 表一致, 缺一些用不到的列(integration / risk_level), 加一些 v2 特性列.
db.exec(`
  CREATE TABLE IF NOT EXISTS sessions_v2 (
    session_id TEXT PRIMARY KEY,
    issue_id TEXT,
    project_id TEXT,
    scope_type TEXT NOT NULL DEFAULT 'issue' CHECK(scope_type IN ('issue','research')),
    research_id TEXT,
    research_role TEXT CHECK(research_role IS NULL OR research_role IN ('chief_researcher','research_assistant')),
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT DEFAULT '',
    session_key TEXT NOT NULL UNIQUE,
    -- Agent SDK 自己管的 session id (--resume 用)
    claude_session_id TEXT,
    -- per-session model: 新建 Session 时由前端选 (opus/sonnet/codex), 缺省回退 config.DEFAULT_MODEL_KEY
    model TEXT DEFAULT 'gpt-5.5',
    -- DEPRECATED: per-session 代理偏好已下线, 改由管理员在面板按 backend 全局配
    -- (data/admin-settings.json, 见 services/admin-settings.js). 列保留避免 migration 风险,
    -- 新行落 DB default=1, 后端 _spawnWindow 不再读它.
    use_proxy INTEGER NOT NULL DEFAULT 1 CHECK(use_proxy IN (0,1)),
    -- per-session 注入上下文语言: 新建 Session 时由前端选 (zh/en), 缺省中文
    language TEXT NOT NULL DEFAULT 'zh' CHECK(language IN ('zh','en')),
    status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','completed','archived')),
    agent_status TEXT NOT NULL DEFAULT 'idle' CHECK(agent_status IN ('idle','running','stale','completed','failed','waiting')),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    last_active TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    last_agent_event TEXT,
    message_count INTEGER NOT NULL DEFAULT 0,
    turn_count INTEGER NOT NULL DEFAULT 0,
    -- 上下文快照, 与生产 sessions 表对齐
    context_snapshot_body TEXT,
    context_snapshot_sources TEXT,
    context_snapshot_at TEXT,
    -- Session 创建时用户确认启用的 Skill / Memory 快照.
    -- 这份快照用于创建后的只读展示, 也用于首轮注入, 避免全局 Skill/Memory 后续变化影响本 Session.
    session_selection_snapshot TEXT,
    session_selection_snapshot_at TEXT,
    session_excluded_skills TEXT,
    session_excluded_memories TEXT,
    -- 累计成本(SDK 提供, 生产栈拿不到)
    total_cost_usd REAL NOT NULL DEFAULT 0,
    -- 历史软删追踪字段: 回收站机制已下线, 新删除不再写这些列.
    original_issue_id TEXT,
    original_project_id TEXT,
    deleted_at TEXT,
    completed_at TEXT,
    FOREIGN KEY (issue_id) REFERENCES issues(id) ON DELETE CASCADE,
    FOREIGN KEY (research_id) REFERENCES researches(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id)
  );
`);

// ===== messages_v2 =====
// 跟生产 messages 表结构对齐, 但是单独一张
db.exec(`
  CREATE TABLE IF NOT EXISTS messages_v2 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('user','assistant','tool','system','thinking','raw')),
    content TEXT NOT NULL,
    -- 结构化展示元数据（如 Session @ 引用来源）；不进入 Agent prompt.
    metadata TEXT,
    -- Claude SDK 事件原文 (JSON), 仅 role='raw' 时使用
    raw_event TEXT,
    -- tool 调用相关
    tool_summary TEXT,
    tool_status TEXT,
    tool_exit_code INTEGER,
    -- 轮次
    turn_number INTEGER,
    turn_summary TEXT,
    -- 收藏
    bookmarked INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
`);

// 新建 Session 时用户明确选择的 @ 目标，在首条人类消息成功提交前暂存于此。
// 这是一次性通信状态，不进入 Session context snapshot / Memory / Knowledge；成功消费后立即删除。
db.exec(`
  CREATE TABLE IF NOT EXISTS session_pending_mentions (
    session_id TEXT PRIMARY KEY,
    mentions_json TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    FOREIGN KEY (session_id) REFERENCES sessions_v2(session_id) ON DELETE CASCADE
  );
`);

// messages_v2 轻量迁移: 持久化 Session @ 来源等 UI 元数据。
(() => {
  try {
    const cols = db.prepare('PRAGMA table_info(messages_v2)').all().map((c: any) => c.name);
    if (!cols.includes('metadata')) {
      db.exec('ALTER TABLE messages_v2 ADD COLUMN metadata TEXT');
      console.log('[mobius/db] migrate: messages_v2.metadata 已加');
    }
  } catch (e) {
    console.warn('[mobius/db] ⚠️ messages_v2.metadata 迁移失败:', (e as Error).message);
  }
})();

// ===== agent_prompt_events =====
// 管理员面板统计用: 每次真正 paste 到 tmux TUI 并提交成功后记录一行.
// 不保存 prompt 内容, 只保存 backend/session/长度, 避免把对话正文复制到审计表.
db.exec(`
  CREATE TABLE IF NOT EXISTS agent_prompt_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    backend_name TEXT NOT NULL,
    session_id TEXT NOT NULL,
    content_length INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
`);

// 索引
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_messages_v2_task ON messages_v2(task_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_v2_issue ON sessions_v2(issue_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_v2_user ON sessions_v2(user_id);
  CREATE INDEX IF NOT EXISTS idx_researches_project ON researches(project_id);
  CREATE INDEX IF NOT EXISTS idx_agent_prompt_events_created ON agent_prompt_events(created_at);
  CREATE INDEX IF NOT EXISTS idx_agent_prompt_events_session_created ON agent_prompt_events(session_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_agent_prompt_events_backend_created ON agent_prompt_events(backend_name, created_at);
`);

// ===== 跨智能体双向通讯链接 (multiagent) =====
// 用户在消息中双向 @ 时注册 (一次 @ 同时建 self→target 与 target→self 两行, 48h 有效);
// /api/multiagent_communication 凭本表放行, 过期/未注册一律拒绝. 单向 @ 不经过本表.
db.exec(`
  CREATE TABLE IF NOT EXISTS multiagent_links (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_user_id TEXT NOT NULL,
    source_session_id TEXT NOT NULL,
    target_session_id TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    last_active TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    expires_at TEXT NOT NULL,
    message_count INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (source_session_id) REFERENCES sessions_v2(session_id) ON DELETE CASCADE,
    FOREIGN KEY (target_session_id) REFERENCES sessions_v2(session_id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_multiagent_links_pair
    ON multiagent_links(source_session_id, target_session_id, expires_at);
`);

// 旧桥接机制 (agent_bridge_channels/messages) 已被 multiagent 直通式通讯取代:
// 零兼容 — 启动时直接 DROP 旧表与关联索引, 历史数据不保留.
db.exec(`
  DROP TABLE IF EXISTS agent_bridge_messages;
  DROP TABLE IF EXISTS agent_bridge_channels;
`);

// 自检: 生产栈表存在(只读), 不动它们.
// 注意: skills/memories 在 v1.7 起改为文件系统存储 (protected_data/), 不再是 SQLite 表, 故不查.
function verifySharedTables() {
  const want = ['users', 'projects', 'issues', 'researches', 'sessions', 'messages'];
  const got = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r: any) => r.name);
  const missing = want.filter(t => !got.includes(t));
  if (missing.length) {
    console.warn(`[mobius/db] ⚠️  生产表缺失(可能影响共享读): ${missing.join(',')}`);
  } else {
    console.log(`[mobius/db] ✅ 共享表全部就位 (${want.join(',')})`);
  }
  console.log(`[mobius/db] ✅ sessions_v2 / messages_v2 已建`);
  console.log(`[mobius/db]    skills/memories 走 protected_data/ 文件系统, 与 DB 无关`);
}
verifySharedTables();

function ensureSessionResearchIndexes() {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_sessions_v2_research ON sessions_v2(research_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_v2_one_chief_per_research
      ON sessions_v2(research_id)
      WHERE research_id IS NOT NULL AND research_role = 'chief_researcher';
  `);
}

// ===== sessions_v2 轻量迁移: 每个 Session 是否使用 proxychains =====
// 存量 session 默认 1, 保持此前 Claude Code 默认走 proxychains 的行为; 新建
// Session 会由前端/路由按模型默认值显式写入。
function migrateSessionsUseProxy() {
  try {
    const cols = db.prepare('PRAGMA table_info(sessions_v2)').all().map((c: any) => c.name);
    if (!cols.includes('use_proxy')) {
      db.exec('ALTER TABLE sessions_v2 ADD COLUMN use_proxy INTEGER NOT NULL DEFAULT 1');
      console.log('[mobius/db] migrate: sessions_v2.use_proxy 已加 (默认 1, 存量保持代理行为)');
    }
  } catch (e) {
    console.warn('[mobius/db] ⚠️  sessions use_proxy 迁移失败:', e.message);
  }
}
migrateSessionsUseProxy();

// ===== sessions_v2 轻量迁移: Session 创建时的 Skill / Memory 选择快照 =====
// 旧字段 session_excluded_* 只能表达 "排除了哪些 id", 不能抵抗后续全局
// Skill/Memory 改名、删除或内容变化. 新字段保存创建时最终启用的条目快照.
function migrateSessionsSelectionSnapshot() {
  try {
    const cols = db.prepare('PRAGMA table_info(sessions_v2)').all().map((c: any) => c.name);
    if (!cols.includes('session_selection_snapshot')) {
      db.exec('ALTER TABLE sessions_v2 ADD COLUMN session_selection_snapshot TEXT');
      console.log('[mobius/db] migrate: sessions_v2.session_selection_snapshot 已加');
    }
    if (!cols.includes('session_selection_snapshot_at')) {
      db.exec('ALTER TABLE sessions_v2 ADD COLUMN session_selection_snapshot_at TEXT');
      console.log('[mobius/db] migrate: sessions_v2.session_selection_snapshot_at 已加');
    }
  } catch (e) {
    console.warn('[mobius/db] ⚠️  sessions selection snapshot 迁移失败:', e.message);
  }
}
migrateSessionsSelectionSnapshot();

// ===== sessions_v2 清理: 回收站机制下线, 历史 deleted Session 不再保留 =====
function purgeDeletedSessionsTrashData() {
  try {
    const cols = db.prepare('PRAGMA table_info(sessions_v2)').all().map((c: any) => c.name);
    if (!cols.includes('status')) return;
    const count = (db.prepare("SELECT COUNT(*) AS c FROM sessions_v2 WHERE status = 'deleted'").get() as any).c;
    if (!count) return;
    const tx = db.transaction(() => {
      db.prepare(`
        DELETE FROM messages_v2
        WHERE task_id IN (SELECT session_id FROM sessions_v2 WHERE status = 'deleted')
      `).run();
      db.prepare("DELETE FROM sessions_v2 WHERE status = 'deleted'").run();
    });
    tx();
    console.log(`[mobius/db] migrate: 已清理 ${count} 条历史回收站 Session (status=deleted)`);
  } catch (e) {
    console.warn('[mobius/db] ⚠️  历史回收站 Session 清理失败:', e.message);
  }
}
purgeDeletedSessionsTrashData();

// ===== sessions_v2 结构迁移: 支持 issue / research 双归属 =====
// 旧表把 issue_id / project_id 做成 NOT NULL, 且 session 只能挂在 issue 下.
// research agent 需要 issue_id=NULL + research_id/role, SQLite 无法 ALTER
// 删除 NOT NULL 约束, 因此这里做一次幂等表重建并保留所有既有列数据.
function migrateSessionsResearchScope() {
  try {
    const info = db.prepare('PRAGMA table_info(sessions_v2)').all() as any[];
    const cols = info.map((c: any) => c.name);
    const issueCol = info.find((c) => c.name === 'issue_id');
    const projectCol = info.find((c) => c.name === 'project_id');
    const needsRebuild =
      !cols.includes('scope_type') ||
      !cols.includes('research_id') ||
      !cols.includes('research_role') ||
      (issueCol && issueCol.notnull) ||
      (projectCol && projectCol.notnull);

    if (!needsRebuild) {
      ensureSessionResearchIndexes();
      return;
    }

    const has = (name: string) => cols.includes(name);
    const expr = (name: string, fallback: string) => has(name) ? name : fallback;
    const targetCols = [
      'session_id', 'issue_id', 'project_id', 'scope_type', 'research_id', 'research_role',
      'user_id', 'name', 'description', 'session_key', 'claude_session_id',
      'model', 'use_proxy', 'status', 'agent_status', 'created_at', 'last_active',
      'last_agent_event', 'message_count', 'turn_count',
      'context_snapshot_body', 'context_snapshot_sources', 'context_snapshot_at',
      'session_selection_snapshot', 'session_selection_snapshot_at',
      'session_excluded_skills', 'session_excluded_memories',
      'total_cost_usd', 'original_issue_id', 'original_project_id',
      'deleted_at', 'completed_at',
    ];
    const selectExprs = [
      expr('session_id', 'NULL'),
      expr('issue_id', 'NULL'),
      expr('project_id', 'NULL'),
      expr('scope_type', "'issue'"),
      expr('research_id', 'NULL'),
      expr('research_role', 'NULL'),
      expr('user_id', 'NULL'),
      expr('name', "''"),
      expr('description', "''"),
      expr('session_key', 'session_id'),
      expr('claude_session_id', 'NULL'),
      expr('model', "'gpt-5.5'"),
      expr('use_proxy', '1'),
      expr('status', "'active'"),
      expr('agent_status', "'idle'"),
      expr('created_at', "strftime('%Y-%m-%dT%H:%M:%fZ','now')"),
      expr('last_active', "strftime('%Y-%m-%dT%H:%M:%fZ','now')"),
      expr('last_agent_event', 'NULL'),
      expr('message_count', '0'),
      expr('turn_count', '0'),
      expr('context_snapshot_body', 'NULL'),
      expr('context_snapshot_sources', 'NULL'),
      expr('context_snapshot_at', 'NULL'),
      expr('session_selection_snapshot', 'NULL'),
      expr('session_selection_snapshot_at', 'NULL'),
      expr('session_excluded_skills', 'NULL'),
      expr('session_excluded_memories', 'NULL'),
      expr('total_cost_usd', '0'),
      expr('original_issue_id', 'NULL'),
      expr('original_project_id', 'NULL'),
      expr('deleted_at', 'NULL'),
      expr('completed_at', 'NULL'),
    ];

    db.pragma('foreign_keys = OFF');
    const tx = db.transaction(() => {
      db.exec(`
        CREATE TABLE sessions_v2_new (
          session_id TEXT PRIMARY KEY,
          issue_id TEXT,
          project_id TEXT,
          scope_type TEXT NOT NULL DEFAULT 'issue' CHECK(scope_type IN ('issue','research')),
          research_id TEXT,
          research_role TEXT CHECK(research_role IS NULL OR research_role IN ('chief_researcher','research_assistant')),
          user_id TEXT NOT NULL,
          name TEXT NOT NULL,
          description TEXT DEFAULT '',
          session_key TEXT NOT NULL UNIQUE,
          claude_session_id TEXT,
          model TEXT DEFAULT 'gpt-5.5',
          -- DEPRECATED, 见上方 schema 同名列的注释.
          use_proxy INTEGER NOT NULL DEFAULT 1 CHECK(use_proxy IN (0,1)),
          status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','completed','archived')),
          agent_status TEXT NOT NULL DEFAULT 'idle' CHECK(agent_status IN ('idle','running','stale','completed','failed','waiting')),
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          last_active TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          last_agent_event TEXT,
          message_count INTEGER NOT NULL DEFAULT 0,
          turn_count INTEGER NOT NULL DEFAULT 0,
          context_snapshot_body TEXT,
          context_snapshot_sources TEXT,
          context_snapshot_at TEXT,
          session_selection_snapshot TEXT,
          session_selection_snapshot_at TEXT,
          session_excluded_skills TEXT,
          session_excluded_memories TEXT,
          total_cost_usd REAL NOT NULL DEFAULT 0,
          original_issue_id TEXT,
          original_project_id TEXT,
          deleted_at TEXT,
          completed_at TEXT,
          FOREIGN KEY (issue_id) REFERENCES issues(id) ON DELETE CASCADE,
          FOREIGN KEY (research_id) REFERENCES researches(id) ON DELETE CASCADE,
          FOREIGN KEY (user_id) REFERENCES users(id)
        );
      `);
      db.prepare(`
        INSERT INTO sessions_v2_new (${targetCols.join(', ')})
        SELECT ${selectExprs.join(', ')}
        FROM sessions_v2
      `).run();
      db.exec('DROP TABLE sessions_v2;');
      db.exec('ALTER TABLE sessions_v2_new RENAME TO sessions_v2;');
    });
    tx();
    db.pragma('foreign_keys = ON');
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_messages_v2_task ON messages_v2(task_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_v2_issue ON sessions_v2(issue_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_v2_user ON sessions_v2(user_id);
    `);
    ensureSessionResearchIndexes();
    console.log('[mobius/db] migrate: sessions_v2 已迁移为 issue/research 双归属结构');
  } catch (e) {
    try { db.pragma('foreign_keys = ON'); } catch {}
    console.warn('[mobius/db] ⚠️  sessions research scope 迁移失败:', e.message);
  }
}
migrateSessionsResearchScope();

// ===== sessions_v2 结构迁移: 扩展 agent_status 枚举值 =====
// 旧表 agent_status CHECK 只允许 ('idle','running','stale'). 现新增 'completed' /
// 'failed' / 'waiting' (由 backend/services/agent-status-syncer.ts 写入), 需放宽 CHECK.
// SQLite 无法 ALTER 修改 CHECK, 这里做一次幂等表重建, 复用 migrateSessionsResearchScope
// 的重建模式: 列结构不变, 仅放宽 agent_status CHECK.
function migrateSessionsV2AgentStatusEnum() {
  try {
    const row = db.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='sessions_v2'"
    ).get() as { sql?: string } | undefined;
    const ddl = row?.sql || '';
    if (!ddl) return; // 表尚未建 (db.ts bootstrap 会建), 跳过
    if (ddl.includes("'completed'") && ddl.includes("'failed'") && ddl.includes("'waiting'")) {
      return; // 已迁移过
    }

    // 列结构不变: 用 PRAGMA 动态拿列名做全列复制 (新表包含旧表所有列)
    const info = db.prepare('PRAGMA table_info(sessions_v2)').all() as any[];
    const colList = info.map((c: any) => c.name).join(', ');

    db.pragma('foreign_keys = OFF');
    const tx = db.transaction(() => {
      db.exec(`
        CREATE TABLE sessions_v2_new (
          session_id TEXT PRIMARY KEY,
          issue_id TEXT,
          project_id TEXT,
          scope_type TEXT NOT NULL DEFAULT 'issue' CHECK(scope_type IN ('issue','research')),
          research_id TEXT,
          research_role TEXT CHECK(research_role IS NULL OR research_role IN ('chief_researcher','research_assistant')),
          user_id TEXT NOT NULL,
          name TEXT NOT NULL,
          description TEXT DEFAULT '',
          session_key TEXT NOT NULL UNIQUE,
          claude_session_id TEXT,
          model TEXT DEFAULT 'gpt-5.5',
          use_proxy INTEGER NOT NULL DEFAULT 1 CHECK(use_proxy IN (0,1)),
          language TEXT NOT NULL DEFAULT 'zh' CHECK(language IN ('zh','en')),
          status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','completed','archived')),
          agent_status TEXT NOT NULL DEFAULT 'idle' CHECK(agent_status IN ('idle','running','stale','completed','failed','waiting')),
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          last_active TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          last_agent_event TEXT,
          message_count INTEGER NOT NULL DEFAULT 0,
          turn_count INTEGER NOT NULL DEFAULT 0,
          context_snapshot_body TEXT,
          context_snapshot_sources TEXT,
          context_snapshot_at TEXT,
          session_selection_snapshot TEXT,
          session_selection_snapshot_at TEXT,
          session_excluded_skills TEXT,
          session_excluded_memories TEXT,
          total_cost_usd REAL NOT NULL DEFAULT 0,
          original_issue_id TEXT,
          original_project_id TEXT,
          deleted_at TEXT,
          completed_at TEXT,
          FOREIGN KEY (issue_id) REFERENCES issues(id) ON DELETE CASCADE,
          FOREIGN KEY (research_id) REFERENCES researches(id) ON DELETE CASCADE,
          FOREIGN KEY (user_id) REFERENCES users(id)
        );
      `);
      db.prepare(`INSERT INTO sessions_v2_new (${colList}) SELECT ${colList} FROM sessions_v2`).run();
      db.exec('DROP TABLE sessions_v2;');
      db.exec('ALTER TABLE sessions_v2_new RENAME TO sessions_v2;');
    });
    tx();
    db.pragma('foreign_keys = ON');
    // DROP TABLE 会连带删除索引, 重建
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_sessions_v2_issue ON sessions_v2(issue_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_v2_user ON sessions_v2(user_id);
    `);
    ensureSessionResearchIndexes();
    console.log('[mobius/db] migrate: sessions_v2 agent_status 枚举已扩展 (idle/running/stale/completed/failed/waiting)');
  } catch (e) {
    try { db.pragma('foreign_keys = ON'); } catch {}
    console.warn('[mobius/db] ⚠️  sessions_v2 agent_status 枚举迁移失败:', e.message);
  }
}
migrateSessionsV2AgentStatusEnum();

// ===== sessions_v2 轻量迁移: 每个 Session 的注入上下文语言 =====
// 存量 session 默认 'zh', 保持此前中文注入行为; 新建 Session 由前端/路由显式写入。
function migrateSessionsLanguage() {
  try {
    const cols = db.prepare('PRAGMA table_info(sessions_v2)').all().map((c: any) => c.name);
    if (!cols.includes('language')) {
      db.exec("ALTER TABLE sessions_v2 ADD COLUMN language TEXT NOT NULL DEFAULT 'zh'");
      console.log("[mobius/db] migrate: sessions_v2.language 已加 (默认 'zh', 存量保持中文注入)");
    }
  } catch (e) {
    console.warn('[mobius/db] ⚠️  sessions language 迁移失败:', e.message);
  }
}
migrateSessionsLanguage();

// Run after legacy table rebuilds; existing and new research agents start enabled.
if (!(db.prepare('PRAGMA table_info(sessions_v2)').all() as Array<{ name: string }>)
  .some(column => column.name === 'research_agent_disabled')) {
  db.exec('ALTER TABLE sessions_v2 ADD COLUMN research_agent_disabled INTEGER NOT NULL DEFAULT 0');
}

// ===== sessions_v2 轻量迁移: risk_level =====
// tasks 路由 (GET /api/tasks/:id/risk, PATCH risk_level) 依赖此列. v2 建表时未含
// (db.ts 建表注释自承), 此前 SELECT/UPDATE risk_level 必抛 "no such column" → 500. 幂等补上.
function migrateSessionsRiskLevel() {
  try {
    const cols = db.prepare('PRAGMA table_info(sessions_v2)').all().map((c: any) => c.name);
    if (!cols.includes('risk_level')) {
      db.exec("ALTER TABLE sessions_v2 ADD COLUMN risk_level TEXT NOT NULL DEFAULT 'medium'");
      console.log("[mobius/db] migrate: sessions_v2.risk_level 已加 (默认 'medium')");
    }
  } catch (e) {
    console.warn('[mobius/db] ⚠️  sessions risk_level 迁移失败:', e.message);
  }
}
migrateSessionsRiskLevel();

// ===== 共享 issues 表轻量迁移: git worktree 支持 =====
// v1 已退役, v2 是唯一栈, issues 表本就被 v2 读写 (insert/updateStatus/...),
// 这里幂等补两列. 缺列才 ALTER, 不重复.
function migrateIssuesWorktree() {
  try {
    const cols = db.prepare('PRAGMA table_info(issues)').all().map((c: any) => c.name);
    if (!cols.includes('use_worktree')) {
      // 列默认 0: 存量 issue 保持原行为 (不动其 session cwd, 不注入 worktree 提示).
      // "新建 Issue 默认开 worktree" 由应用层保证 (前端勾选默认 true + POST 缺省 true).
      db.exec('ALTER TABLE issues ADD COLUMN use_worktree INTEGER NOT NULL DEFAULT 0');
      console.log('[mobius/db] migrate: issues.use_worktree 已加 (存量=0, 新建由应用层默认开)');
    }
    if (!cols.includes('worktree_branch')) {
      db.exec("ALTER TABLE issues ADD COLUMN worktree_branch TEXT NOT NULL DEFAULT ''");
      console.log('[mobius/db] migrate: issues.worktree_branch 已加');
    }
    // 规范化兜底: use_worktree=1 但分支为空 = 非法状态, 只可能来自旧的
    // "ADD COLUMN DEFAULT 1" 把存量行一刀切成 1. 合法的 worktree issue 必有分支
    // (POST 总会写 branch). 故把这类行回正为 0, 保护存量 issue/session 原行为. 幂等.
    const fixed = db.prepare(
      "UPDATE issues SET use_worktree = 0 WHERE use_worktree = 1 AND (worktree_branch IS NULL OR trim(worktree_branch) = '')"
    ).run();
    if (fixed.changes > 0) {
      console.log(`[mobius/db] migrate: 规范化 ${fixed.changes} 条存量 issue use_worktree → 0`);
    }
  } catch (e) {
    console.warn('[mobius/db] ⚠️  issues worktree 迁移失败:', e.message);
  }
}
migrateIssuesWorktree();

// ===== 共享 issues 表轻量迁移: 系统宏观规划模式 =====
// is_planning=1 表示这是一个"规划 Issue", 创建时自动绑定一个预配置规划 Session,
// 仅启用 mobius-planner SKILL + 全量 Memory, 前端隐藏执行控件改为 Markdown 编辑器.
// 缺列才 ALTER, 幂等.
function migrateIssuesIsPlanning() {
  try {
    const cols = db.prepare('PRAGMA table_info(issues)').all().map((c: any) => c.name);
    if (!cols.includes('is_planning')) {
      db.exec('ALTER TABLE issues ADD COLUMN is_planning INTEGER NOT NULL DEFAULT 0');
      console.log('[mobius/db] migrate: issues.is_planning 已加 (默认 0, 存量=普通 Issue)');
    }
  } catch (e) {
    console.warn('[mobius/db] ⚠️  issues is_planning 迁移失败:', e.message);
  }
}
migrateIssuesIsPlanning();

// ===== 共享 projects 表轻量迁移: 项目级 "默认是否使用 git worktree" 开关 =====
// 新建 Issue 时, worktree 勾选框的默认勾选状态取自所属项目的该字段.
// 缺列才 ALTER, 幂等.
function migrateProjectsDefaultWorktree() {
  try {
    const cols = db.prepare('PRAGMA table_info(projects)').all().map((c: any) => c.name);
    if (!cols.includes('default_use_worktree')) {
      // 默认 1: 保持存量行为 —— 旧前端新建 Issue 时 worktree 勾选框 useState(true) 默认打钩,
      // 故存量项目沿用 "默认勾选". 项目创建/设置页可改成 0 (默认不勾选).
      db.exec('ALTER TABLE projects ADD COLUMN default_use_worktree INTEGER NOT NULL DEFAULT 1');
      console.log('[mobius/db] migrate: projects.default_use_worktree 已加 (默认 1, 保持存量行为)');
    }
  } catch (e) {
    console.warn('[mobius/db] ⚠️  projects default_use_worktree 迁移失败:', e.message);
  }
}
migrateProjectsDefaultWorktree();

// ===== 共享 projects 表轻量迁移: Research 系统开关 =====
// 默认关闭. 只有开启后项目页才展示 Research 入口, 后端也拒绝创建 research.
function migrateProjectsResearchEnabled() {
  try {
    const cols = db.prepare('PRAGMA table_info(projects)').all().map((c: any) => c.name);
    if (!cols.includes('research_enabled')) {
      db.exec('ALTER TABLE projects ADD COLUMN research_enabled INTEGER NOT NULL DEFAULT 0');
      console.log('[mobius/db] migrate: projects.research_enabled 已加 (默认关闭)');
    }
  } catch (e) {
    console.warn('[mobius/db] ⚠️  projects research_enabled 迁移失败:', e.message);
  }
}
migrateProjectsResearchEnabled();

// ===== 共享 projects 表数据规范化: Research 启用时强制禁用 worktree =====
// 业务规则: 项目启用 Research 系统时, default_use_worktree 必须为 0. 修正存量脏数据.
// (routes/projects.js 在 POST/PATCH 已强制写入, 这里覆盖迁移之前的历史行.)
function normalizeProjectsResearchWorktreeRule() {
  try {
    const res = db.prepare(
      'UPDATE projects SET default_use_worktree = 0 WHERE research_enabled = 1 AND default_use_worktree = 1'
    ).run();
    if (res.changes > 0) {
      console.log(`[mobius/db] normalize: ${res.changes} project(s) research_enabled=1 → default_use_worktree=0`);
    }
  } catch (e) {
    console.warn('[mobius/db] ⚠️  projects research↔worktree 规范化失败:', e.message);
  }
}
normalizeProjectsResearchWorktreeRule();

// ===== 共享 projects 表数据规范化: 自迭代项目强制禁用 worktree =====
// 业务规则: 自迭代项目 (bind_path === APP_DIR, 即 is_self_develop) 不走 git worktree ——
// agent 必须直接在主 checkout 上改, 再用 `python3 start.py` 部署; worktree 会切到独立工作副本,
// 导致部署拿不到改动. 此处覆盖该规则落地之前的历史自迭代项目 (新建已在 routes/projects.ts 强制 false).
function normalizeProjectsSelfDevelopWorktreeRule() {
  try {
    if (!APP_DIR) return;
    const res = db.prepare(
      'UPDATE projects SET default_use_worktree = 0 WHERE bind_path = ? AND default_use_worktree = 1'
    ).run(APP_DIR);
    if (res.changes > 0) {
      console.log(`[mobius/db] normalize: ${res.changes} self-develop project(s) → default_use_worktree=0`);
    }
  } catch (e) {
    console.warn('[mobius/db] ⚠️  self-develop worktree 规范化失败:', e.message);
  }
}
normalizeProjectsSelfDevelopWorktreeRule();

// ===== 共享 projects 表轻量迁移: 每项目可配置的 "被遗忘 running.flag 提醒消息" =====
// forgotten-flag-scanner 检测到 "agent 停工但 running.flag 未删" 时, 自动给该
// session 发这条消息. NULL/空 → 用 scanner 内置默认文案. 缺列才 ALTER, 幂等.
function migrateProjectsForgottenFlagMessage() {
  try {
    const cols = db.prepare('PRAGMA table_info(projects)').all().map((c: any) => c.name);
    if (!cols.includes('forgotten_flag_message')) {
      db.exec('ALTER TABLE projects ADD COLUMN forgotten_flag_message TEXT');
      console.log('[mobius/db] migrate: projects.forgotten_flag_message 已加 (NULL=用默认文案)');
    }
    const legacyMessages = new Set(LEGACY_FORGOTTEN_FLAG_MESSAGES.map((message: string) => message.trim()));
    const rows = db.prepare(`
      SELECT id, forgotten_flag_message
      FROM projects
      WHERE forgotten_flag_message IS NOT NULL AND trim(forgotten_flag_message) <> ''
    `).all() as Array<{ id: string; forgotten_flag_message: string }>;
    const update = db.prepare('UPDATE projects SET forgotten_flag_message = ? WHERE id = ?');
    let migrated = 0;
    const migrate = db.transaction(() => {
      for (const row of rows) {
        const current = row.forgotten_flag_message;
        const normalized = normalizeForgottenFlagMessage(current);
        if (normalized === current) continue;
        update.run(legacyMessages.has(current.trim()) ? null : normalized, row.id);
        migrated += 1;
      }
    });
    migrate();
    if (migrated > 0) {
      console.log(`[mobius/db] migrate: ${migrated} project(s) upgraded from legacy forgotten-flag guidance`);
    }
  } catch (e) {
    console.warn('[mobius/db] ⚠️  projects forgotten_flag_message 迁移失败:', e.message);
  }
}
migrateProjectsForgottenFlagMessage();

// ===== 共享 projects 表轻量迁移: running.flag 提醒策略 =====
// 同一 flag 实例按 session 归属区分: init 决定首次提醒等待, backoff 决定后续
// 等待倍数, patience 决定最多提醒次数. 旧 interval 列保留为 init 的兼容别名.
function migrateProjectsForgottenFlagIntervals() {
  try {
    const cols = db.prepare('PRAGMA table_info(projects)').all().map((c: any) => c.name);
    if (!cols.includes('forgotten_flag_issue_interval_minutes')) {
      db.exec(`ALTER TABLE projects ADD COLUMN forgotten_flag_issue_interval_minutes INTEGER NOT NULL DEFAULT ${DEFAULT_FORGOTTEN_FLAG_ISSUE_INTERVAL_MINUTES}`);
      console.log(`[mobius/db] migrate: projects.forgotten_flag_issue_interval_minutes 已加 (默认 ${DEFAULT_FORGOTTEN_FLAG_ISSUE_INTERVAL_MINUTES} 分钟)`);
    }
    if (!cols.includes('forgotten_flag_research_interval_minutes')) {
      db.exec(`ALTER TABLE projects ADD COLUMN forgotten_flag_research_interval_minutes INTEGER NOT NULL DEFAULT ${DEFAULT_FORGOTTEN_FLAG_RESEARCH_INTERVAL_MINUTES}`);
      console.log(`[mobius/db] migrate: projects.forgotten_flag_research_interval_minutes 已加 (默认 ${DEFAULT_FORGOTTEN_FLAG_RESEARCH_INTERVAL_MINUTES} 分钟)`);
    }
    const colsAfterLegacy = db.prepare('PRAGMA table_info(projects)').all().map((c: any) => c.name);
    if (!colsAfterLegacy.includes('forgotten_flag_issue_init_minutes')) {
      db.exec(`ALTER TABLE projects ADD COLUMN forgotten_flag_issue_init_minutes INTEGER NOT NULL DEFAULT ${DEFAULT_FORGOTTEN_FLAG_ISSUE_INTERVAL_MINUTES}`);
      db.exec('UPDATE projects SET forgotten_flag_issue_init_minutes = forgotten_flag_issue_interval_minutes');
      console.log(`[mobius/db] migrate: projects.forgotten_flag_issue_init_minutes 已加 (默认 ${DEFAULT_FORGOTTEN_FLAG_ISSUE_INTERVAL_MINUTES} 分钟)`);
    }
    if (!colsAfterLegacy.includes('forgotten_flag_issue_backoff')) {
      db.exec(`ALTER TABLE projects ADD COLUMN forgotten_flag_issue_backoff REAL NOT NULL DEFAULT ${DEFAULT_FORGOTTEN_FLAG_ISSUE_BACKOFF}`);
      console.log(`[mobius/db] migrate: projects.forgotten_flag_issue_backoff 已加 (默认 ${DEFAULT_FORGOTTEN_FLAG_ISSUE_BACKOFF})`);
    }
    if (!colsAfterLegacy.includes('forgotten_flag_issue_patience')) {
      db.exec(`ALTER TABLE projects ADD COLUMN forgotten_flag_issue_patience INTEGER NOT NULL DEFAULT ${DEFAULT_FORGOTTEN_FLAG_ISSUE_PATIENCE}`);
      console.log(`[mobius/db] migrate: projects.forgotten_flag_issue_patience 已加 (默认 ${DEFAULT_FORGOTTEN_FLAG_ISSUE_PATIENCE} 次)`);
    }
    if (!colsAfterLegacy.includes('forgotten_flag_research_init_minutes')) {
      db.exec(`ALTER TABLE projects ADD COLUMN forgotten_flag_research_init_minutes INTEGER NOT NULL DEFAULT ${DEFAULT_FORGOTTEN_FLAG_RESEARCH_INTERVAL_MINUTES}`);
      db.exec('UPDATE projects SET forgotten_flag_research_init_minutes = forgotten_flag_research_interval_minutes');
      console.log(`[mobius/db] migrate: projects.forgotten_flag_research_init_minutes 已加 (默认 ${DEFAULT_FORGOTTEN_FLAG_RESEARCH_INTERVAL_MINUTES} 分钟)`);
    }
    if (!colsAfterLegacy.includes('forgotten_flag_research_backoff')) {
      db.exec(`ALTER TABLE projects ADD COLUMN forgotten_flag_research_backoff REAL NOT NULL DEFAULT ${DEFAULT_FORGOTTEN_FLAG_RESEARCH_BACKOFF}`);
      console.log(`[mobius/db] migrate: projects.forgotten_flag_research_backoff 已加 (默认 ${DEFAULT_FORGOTTEN_FLAG_RESEARCH_BACKOFF})`);
    }
    if (!colsAfterLegacy.includes('forgotten_flag_research_patience')) {
      db.exec(`ALTER TABLE projects ADD COLUMN forgotten_flag_research_patience INTEGER NOT NULL DEFAULT ${DEFAULT_FORGOTTEN_FLAG_RESEARCH_PATIENCE}`);
      console.log(`[mobius/db] migrate: projects.forgotten_flag_research_patience 已加 (默认 ${DEFAULT_FORGOTTEN_FLAG_RESEARCH_PATIENCE} 次)`);
    }
  } catch (e) {
    console.warn('[mobius/db] ⚠️  projects forgotten_flag policy 迁移失败:', e.message);
  }
}
migrateProjectsForgottenFlagIntervals();

// ===== 共享 projects 表轻量迁移: 绑定路径是否为"手动输入(不校验)" =====
// 手动输入的路径(work_dir 外/不存在亦可)必须记住其 manual 属性, 否则后续
// 任意一次保存(哪怕没动路径)会重新走严格 resolveBindPath, 把路径静默重写/回撤.
// 缺列才 ALTER, 幂等. 默认 0: 存量路径都是经严格校验进来的, 按非手动处理.
function migrateProjectsBindPathManual() {
  try {
    const cols = db.prepare('PRAGMA table_info(projects)').all().map((c: any) => c.name);
    if (!cols.includes('bind_path_manual')) {
      db.exec('ALTER TABLE projects ADD COLUMN bind_path_manual INTEGER NOT NULL DEFAULT 0');
      console.log('[mobius/db] migrate: projects.bind_path_manual 已加 (默认 0, 存量按严格校验路径处理)');
    }
  } catch (e) {
    console.warn('[mobius/db] ⚠️  projects bind_path_manual 迁移失败:', e.message);
  }
}
migrateProjectsBindPathManual();

// ===== 共享 projects 表轻量迁移: 拓展系统 (kind / extension_name / disabled / default hidden) =====
// kind='extension' 的项目由 mobius/extension/<name>/ 目录自动 upsert; bind_path 强制为 APP_DIR,
// worktree/research 强制关闭. disabled=1 表示拓展目录已删除但 DB 行保留 (用户数据不丢).
// 缺列才 ALTER, 幂等.
function migrateProjectsExtensionColumns() {
  try {
    const cols = db.prepare('PRAGMA table_info(projects)').all().map((c: any) => c.name);
    if (!cols.includes('kind')) {
      // SQLite ALTER ADD COLUMN 不支持 CHECK 子句 (会直接报 syntax error); 约束放在
      // schema.sql 的空库建表里, 存量迁移只保证列存在 + 默认值正确.
      db.exec("ALTER TABLE projects ADD COLUMN kind TEXT NOT NULL DEFAULT 'normal'");
      console.log("[mobius/db] migrate: projects.kind 已加 (默认 'normal')");
    }
    if (!cols.includes('extension_name')) {
      db.exec('ALTER TABLE projects ADD COLUMN extension_name TEXT');
      console.log('[mobius/db] migrate: projects.extension_name 已加 (默认 NULL)');
    }
    if (!cols.includes('disabled')) {
      db.exec('ALTER TABLE projects ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0');
      console.log('[mobius/db] migrate: projects.disabled 已加 (默认 0)');
    }
    if (cols.includes('extension_default_hidden')) {
      // 特性已移除: 拓展一律默认可见, 由用户自己隐藏/恢复. 列不再被读写, 删掉以免 API 经 ...row 泄漏.
      db.exec('ALTER TABLE projects DROP COLUMN extension_default_hidden');
      console.log('[mobius/db] migrate: projects.extension_default_hidden 已删 (拓展默认可见, 特性移除)');
    }
    db.exec(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_extension_name ' +
      'ON projects(extension_name) WHERE extension_name IS NOT NULL'
    );
  } catch (e) {
    console.warn('[mobius/db] ⚠️  projects extension 迁移失败:', e.message);
  }
}
migrateProjectsExtensionColumns();

// ===== 共享 projects 表轻量迁移: 项目级默认模型偏好 =====
// 新建 Session 时, 模型下拉的初始值取自该字段. NULL = 未指定 (跟系统全局默认).
// 缺列才 ALTER, 幂等.
function migrateProjectsDefaultModel() {
  try {
    const cols = db.prepare('PRAGMA table_info(projects)').all().map((c: any) => c.name);
    if (!cols.includes('default_model')) {
      db.exec('ALTER TABLE projects ADD COLUMN default_model TEXT');
      console.log('[mobius/db] migrate: projects.default_model 已加 (默认 NULL, 跟随系统默认)');
    }
  } catch (e) {
    console.warn('[mobius/db] ⚠️  projects default_model 迁移失败:', e.message);
  }
}
migrateProjectsDefaultModel();

// ===== 共享 projects 表轻量迁移: 项目卡片边框主题 =====
// auto = 保持存量行为: 自迭代项目金边, 普通项目默认边框. 其他值由前端候选主题解释.
function migrateProjectsCardBorderTheme() {
  try {
    const cols = db.prepare('PRAGMA table_info(projects)').all().map((c: any) => c.name);
    if (!cols.includes('card_border_theme')) {
      db.exec("ALTER TABLE projects ADD COLUMN card_border_theme TEXT NOT NULL DEFAULT 'auto'");
      console.log("[mobius/db] migrate: projects.card_border_theme 已加 (默认 'auto')");
    }
  } catch (e) {
    console.warn('[mobius/db] ⚠️  projects card_border_theme 迁移失败:', e.message);
  }
}
migrateProjectsCardBorderTheme();

function migrateProjectsAimuxRemoteInventory() {
  try {
    const cols = db.prepare('PRAGMA table_info(projects)').all().map((c: any) => c.name);
    if (!cols.includes('aimux_remote_inventory')) {
      db.exec("ALTER TABLE projects ADD COLUMN aimux_remote_inventory TEXT NOT NULL DEFAULT '[]'");
      console.log("[mobius/db] migrate: projects.aimux_remote_inventory 已加 (默认 [])");
    }
  } catch (e) {
    console.warn('[mobius/db] ⚠️  projects aimux_remote_inventory 迁移失败:', e.message);
  }
}
migrateProjectsAimuxRemoteInventory();

// ===== 每用户的项目星标 =====
// 星标是用户自己的排序偏好, 不改变项目本身的所有权或元数据.
function migrateProjectUserStars() {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS project_user_stars (
        project_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        PRIMARY KEY (project_id, user_id),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_project_user_stars_user ON project_user_stars(user_id);
    `);
  } catch (e) {
    console.warn('[mobius/db] ⚠️  project user stars 迁移失败:', e.message);
  }
}
migrateProjectUserStars();

// ===== 每用户的 issue 星标 =====
// 用户在 issue 上的个人收藏, 用于列表排序 (区别于 issues.pinned 的项目级全局置顶,
// 后者是 manager 权限设置, 所有用户共享).
function migrateIssueUserStars() {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS issue_user_stars (
        issue_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        PRIMARY KEY (issue_id, user_id),
        FOREIGN KEY (issue_id) REFERENCES issues(id) ON DELETE CASCADE,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_issue_user_stars_user ON issue_user_stars(user_id);
    `);
  } catch (e) {
    console.warn('[mobius/db] ⚠️  issue user stars 迁移失败:', e.message);
  }
}
migrateIssueUserStars();
// ===== 每项目、每用户的用户级 Skill/Memory 与内置 Skill 白名单 =====
// 行不存在 = 两类白名单都不存在, 创建 Session 时沿用原行为展示全部用户级条目.
// 某列为 NULL = 该类白名单不存在; 某列为 JSON 数组 = 该类白名单已启用.
function migrateProjectUserContextWhitelists() {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS project_user_context_whitelists (
        project_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        skill_ids TEXT,
        builtin_skill_ids TEXT,
        memory_ids TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        PRIMARY KEY (project_id, user_id),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );
    `);
    const cols = db.prepare('PRAGMA table_info(project_user_context_whitelists)').all().map((c: any) => c.name);
    if (!cols.includes('builtin_skill_ids')) {
      db.exec('ALTER TABLE project_user_context_whitelists ADD COLUMN builtin_skill_ids TEXT');
      console.log('[mobius/db] migrate: project_user_context_whitelists.builtin_skill_ids 已加');
    }
  } catch (e) {
    console.warn('[mobius/db] ⚠️  project user context whitelist 迁移失败:', e.message);
  }
}
migrateProjectUserContextWhitelists();

// ===== 每用户的"拓展项目隐藏"标记 =====
// 拓展项目是全局共享的 (一个 mobius/extension/<name>/ 目录, 一行 DB), 每个用户都能在
// 项目页看到. 该表让用户把不想看到的拓展卡片"隐藏"起来 (隐藏不影响其它用户). 管理员
// 面板可列出全部 (user, project) 隐藏对并撤销隐藏. "彻底删除"语义由路由层负责:
// 在 insert 这张表之前事务性删掉该用户在该拓展上的 sessions/issues/stars/whitelist.
function migrateProjectUserHidden() {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS project_user_hidden (
        project_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        hidden_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        PRIMARY KEY (project_id, user_id),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_project_user_hidden_user ON project_user_hidden(user_id);
      -- 可见性单一来源是 user_muted_projects (mute). 把历史的 project_user_hidden (拓展隐藏/purge)
      -- 一次性并入 mute, 保证 A⊆B, 这样网关只需看 muted 即可, 不丢任何历史隐藏. 幂等.
      INSERT OR IGNORE INTO user_muted_projects (user_id, project_id, muted_at)
      SELECT user_id, project_id, COALESCE(hidden_at, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      FROM project_user_hidden;
    `);
  } catch (e) {
    console.warn('[mobius/db] ⚠️  project_user_hidden 迁移失败:', e.message);
  }
}
migrateProjectUserHidden();

// ===== 项目待办 =====
// 项目设置右侧的轻量 checklist。与 issues/researches 分离, 只表示项目级待办,
// 不创建会话、不参与 agent 执行链路。后端和 agent 可通过 HTTP endpoint 或 repository 读取。
function migrateProjectTodos() {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS project_todos (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        completed INTEGER NOT NULL DEFAULT 0 CHECK(completed IN (0,1)),
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_by TEXT NOT NULL,
        updated_by TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        completed_at TEXT,
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
        FOREIGN KEY (created_by) REFERENCES users(id),
        FOREIGN KEY (updated_by) REFERENCES users(id)
      );
      CREATE INDEX IF NOT EXISTS idx_project_todos_project_order
      ON project_todos(project_id, completed, sort_order, created_at);
    `);
  } catch (e) {
    console.warn('[mobius/db] ⚠️  project_todos 迁移失败:', e.message);
  }
}
migrateProjectTodos();

// ===== 群聊 (conversations) =====
// 微信式混合群聊: 成员含真人用户(users) + 小莫/分身(sessions_v2 的 agent).
// 与 user_groups(员工组织部门) 完全无关, 用 conversations 命名避免歧义.
// 群不依赖 issue/workspace, 故独立于 sessions_v2 体系 (sessions_v2.scope_type 只有 issue/research).
function migrateConversations() {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        last_active TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS idx_conversations_owner ON conversations(owner_id);

      CREATE TABLE IF NOT EXISTS conversation_members (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id TEXT NOT NULL,
        member_type TEXT NOT NULL CHECK(member_type IN ('user','agent')),
        member_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member' CHECK(role IN ('owner','member')),
        agent_session_id TEXT,
        agent_owner_id TEXT,
        joined_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        UNIQUE(conversation_id, member_type, member_id),
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_conv_members_member ON conversation_members(member_type, member_id);
      CREATE INDEX IF NOT EXISTS idx_conv_members_conv ON conversation_members(conversation_id);

      CREATE TABLE IF NOT EXISTS conversation_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        sender_type TEXT NOT NULL CHECK(sender_type IN ('user','agent')),
        sender_name TEXT NOT NULL,
        content TEXT NOT NULL,
        mention_targets TEXT,
        source_agent_session TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_conv_messages_conv ON conversation_messages(conversation_id, id);
    `);
  } catch (e) {
    console.warn('[mobius/db] ⚠️  conversations 迁移失败:', e.message);
  }
}
migrateConversations();

// 群成员在线心跳: conversation_members.last_seen_at 由群 SSE 连接/轮询时更新, 用于判断在线.
function migrateConversationPresence() {
  try {
    db.exec(`ALTER TABLE conversation_members ADD COLUMN last_seen_at TEXT`);
  } catch (e) {
    // 列已存在则忽略
  }
}
migrateConversationPresence();

// 未读计数: conversation_members.last_read_message_id 记录每个 user 成员的已读位置.
function migrateConversationRead() {
  try {
    db.exec(`ALTER TABLE conversation_members ADD COLUMN last_read_message_id INTEGER NOT NULL DEFAULT 0`);
  } catch (e) {
    // 列已存在则忽略
  }
}
migrateConversationRead();

// 区分群聊(group)/1v1私聊(direct).
function migrateConversationType() {
  try {
    db.exec(`ALTER TABLE conversations ADD COLUMN type TEXT NOT NULL DEFAULT 'group'`);
  } catch (e) {
    // 列已存在则忽略
  }
}
migrateConversationType();

// 修正已有 1v1 私聊(恰好 2 个 user 成员, 无 agent)的 type: 迁移时默认 'group' 是错的.
function fixDirectConversationType() {
  try {
    db.prepare(`UPDATE conversations SET type = 'direct' WHERE type = 'group' AND id IN (
      SELECT conversation_id FROM conversation_members
      GROUP BY conversation_id
      HAVING COUNT(*) = 2
        AND SUM(CASE WHEN member_type != 'user' THEN 1 ELSE 0 END) = 0
    )`).run();
  } catch (e) {
    // type 列尚未建或已修正则忽略
  }
}
fixDirectConversationType();

/*
 * Create the durable Mobius scheduled wake-up store for both new and existing databases.
 */
function migrateScheduledWakeups() {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS scheduled_wakeups (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        mode TEXT NOT NULL CHECK(mode IN ('once','interval')),
        schedule_seconds INTEGER NOT NULL CHECK(schedule_seconds > 0),
        reminder TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','completed','cancelled')),
        next_run_at TEXT,
        last_run_at TEXT,
        last_status TEXT CHECK(last_status IS NULL OR last_status IN ('ok','error')),
        last_error TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY (session_id) REFERENCES sessions_v2(session_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_scheduled_wakeups_due
        ON scheduled_wakeups(status, next_run_at);
      CREATE INDEX IF NOT EXISTS idx_scheduled_wakeups_user
        ON scheduled_wakeups(user_id, status, next_run_at);
      CREATE INDEX IF NOT EXISTS idx_scheduled_wakeups_session
        ON scheduled_wakeups(user_id, session_id, status);
      CREATE TABLE IF NOT EXISTS scheduled_wakeup_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        wakeup_id TEXT NOT NULL,
        scheduled_for TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('dispatching','ok','error')),
        turn_number INTEGER,
        error TEXT,
        started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        finished_at TEXT,
        UNIQUE(wakeup_id, scheduled_for),
        FOREIGN KEY (wakeup_id) REFERENCES scheduled_wakeups(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_scheduled_wakeup_runs_job
        ON scheduled_wakeup_runs(wakeup_id, id DESC);
    `);
  } catch (e) {
    console.warn('[mobius/db] ⚠️  scheduled wake-ups 迁移失败:', (e as Error).message);
  }
}
migrateScheduledWakeups();

export { db, DB_PATH };
