/**
 * 抽象登录层 —— 只有接口声明，没有任何实现。
 * Abstract login layer — interface declarations only, no implementation.
 *
 * 作用：routes/auth.ts 的登录对普通用户只调一次 authenticate(username, password)，拿回一个本地 users 行。
 * 密码是本地校验还是交给外部系统校验，由这里选出来的实现决定，登录路由不关心。
 * Purpose: for ordinary users the login route in routes/auth.ts calls authenticate(username,
 * password) once and gets back a local users row. Whether the password is checked locally or by
 * an external system is up to the implementation chosen here; the login route does not care.
 *
 * 两条硬规则：
 * Two hard rules:
 *   1. 管理员永远本地鉴权。role='admin' 的账号不经过这个接口，不读外部系统，不绑定外部账号。
 *      Admins always authenticate locally. Accounts with role='admin' never go through this
 *      interface, never touch the external system and are never linked to an external account.
 *   2. 对外部账号只读不写。Mobius 不在外部系统里创建账号、不改密码、不封禁；外部账号的增删改
 *      一律在外部系统那边完成。外部 meta 有两张表：mobius_readonly_external_meta_in_supabase
 *      由外部维护、Mobius 只读；mobius_readwrite_external_meta_in_supabase 是 Mobius 自己的，
 *      唯一允许写的表（setUserReadWriteExternalMeta）。两张都不碰账号本身。
 *      Read-only with respect to external accounts. Mobius never creates accounts, changes
 *      passwords or bans anyone in the external system; external accounts are managed on the
 *      external side. There are two meta tables: mobius_readonly_external_meta_in_supabase,
 *      maintained by the external side and read-only for Mobius; and
 *      mobius_readwrite_external_meta_in_supabase, Mobius's own table and the only one it may
 *      write (setUserReadWriteExternalMeta). Neither touches the account itself.
 *   3. 启用外部登录后，管理中心不能再创建普通用户（他们在外部系统注册后自己登录进来），
 *      只允许创建管理员；界面要把这个原因说清楚。见 canCreateLocalAccount。
 *      With external login enabled, the admin center can no longer create ordinary users (they
 *      register on the external side and log in by themselves); only admins may be created, and
 *      the UI must explain why. See canCreateLocalAccount.
 *
 * 外部用户永远成不了管理员：首次登录自动建的本地行 role 固定为 'user'；外部系统资料里写什么都
 * 不会改变本地 role。把外部账号绑到已有 admin 行上视为配置错误，authenticate 直接拒绝。
 * External users can never become admins: a row created on first login is always role='user';
 * nothing in the external profile changes the local role. Linking an external account to an
 * existing admin row is treated as a configuration error and authenticate refuses it.
 *
 * 用哪个实现由环境变量 USE_CLOUD_USER_DATABASE_ENABLE 在进程启动时决定，运行中不切换：
 * Which implementation is used is decided once at process start by USE_CLOUD_USER_DATABASE_ENABLE:
 *   local     用本地 users.password_hash 做 bcrypt 校验（一直以来的做法）
 *             bcrypt against the local users.password_hash (what has always been done)
 *   supabase  把密码交给 Supabase Auth 校验一次；拿回来的 token 只在后端内存里用一下，不会发给客户端
 *             hand the password to Supabase Auth once; the token that comes back stays in backend
 *             memory and is never sent to a client
 *
 * 本地 users 表上会用到这三列：auth_subject（外部账号 id）、auth_email（外部登录名）、
 * externally_banned_at（被外部封禁的时间）。吊销令牌仍然靠 token_version。
 * Three local users columns are involved: auth_subject (external account id), auth_email
 * (external login name), externally_banned_at (when the external side banned the user).
 * Revoking tokens still goes through token_version.
 */

/**
 * authenticate 为什么失败。登录路由据此返回它一直以来的那几种响应。
 * Why authenticate failed. The login route maps these onto the responses it has always returned.
 */
export type AuthenticateFailure = 'invalid' | 'banned' | 'unavailable';

export type AuthenticateResult =
  | { ok: true; user: any; created: boolean }
  | { ok: false; reason: AuthenticateFailure };

export interface LoginProvider {
  readonly kind: 'local' | 'supabase';

  /**
   * 启动时检查登录提供方能不能用。启用了外部提供方但检查不通过，就不要启动。
   * Check at startup that the login provider is usable. If an external provider is enabled and
   * this check fails, do not start.
   */
  health(): Promise<{ ok: true; detail: string } | { ok: false; reason: string }>;

  /**
   * 校验一个普通用户的用户名和密码，返回对应的本地 users 行。管理员不走这里（见 shouldAuthenticateLocally）。
   * Verify a non-admin user's username and password and return the matching local users row.
   * Admins do not go through here (see shouldAuthenticateLocally).
   *
   * local：    按用户名查（不分大小写）再比 bcrypt；这个行必须已经存在。
   *           look up by username (case-insensitive) and compare bcrypt; the row must already exist.
   * supabase： 把密码交给 Supabase Auth 校验；按 users.auth_subject 找本地行，找不到就新建一个
   *           （新建的行 role 固定为 'user'，默认组，工作目录按用户名派生）。
   *           have Supabase Auth verify the password; find the local row by users.auth_subject,
   *           creating one if there is none yet (new rows are always role='user', default group,
   *           work dir derived from the username).
   *
   * 密码错误不抛异常，返回 ok:false。外部系统说这个账号被停用了返回 'banned'；外部系统连不上
   * 返回 'unavailable'，调用方回 503。解析到的本地行是 admin 时返回 invalid，不放行。
   * A wrong password is not an exception: return ok:false. Return 'banned' when the external
   * system says the account is disabled; return 'unavailable' when it cannot be reached and the
   * caller answers 503. If the resolved local row turns out to be an admin, return invalid.
   */
  authenticate(username: string, password: string): Promise<AuthenticateResult>;

  /**
   * 读这个用户的"只读外部 meta"——表 mobius_readonly_external_meta_in_supabase 里由外部系统维护、
   * Mobius 只能看不能改的那一行，按 subject 定位。
   * 没有就返回 null。local 实现没有外部表，永远返回 null。
   * Read this user's read-only external meta: the row in mobius_readonly_external_meta_in_supabase
   * that the external side maintains and Mobius may only read, looked up by subject. Return null when there is none. The local implementation
   * has no external table and always returns null.
   */
  getUserReadOnlyExternalMeta(subject: string): Promise<ExternalMeta | null>;

  /**
   * 读这个用户的"读写外部 meta"——Mobius 自己的表 mobius_readwrite_external_meta_in_supabase 里的那一行。
   * 没有就返回 null。local 实现没有外部表，永远返回 null。
   * Read this user's read-write external meta: its row in Mobius's own table
   * mobius_readwrite_external_meta_in_supabase. Return null when there is none. The local implementation
   * has no external table and always returns null.
   */
  getUserReadWriteExternalMeta(subject: string): Promise<ExternalMeta | null>;

  /**
   * 写这个用户的"读写外部 meta"（按 subject 定位，有则更新，无则插入），返回写完后的整行。
   * 这是 Mobius 自己的表，不是外部账号，所以允许写。local 实现没有外部表，调用即抛错。
   * Write this user's read-write external meta (looked up by subject; update if present, insert
   * otherwise) and return the row as written. This is Mobius's own table, not the external
   * account, so writing is allowed. The local implementation has no external table and throws.
   */
  setUserReadWriteExternalMeta(subject: string, data: Record<string, unknown>): Promise<ExternalMeta>;

  /**
   * 算出这个普通用户在 Mobius 里的权限。底层只依赖 getUserReadOnlyExternalMeta：把只读外部 meta
   * 里和权限有关的字段翻译成 capabilities。只读 meta 为 null 或外部不可达时返回默认权限。
   * 它永远算不出管理员——role 固定 'user'，这里只决定普通用户能做什么。
   * Resolve this ordinary user's privileges inside Mobius. Built only on getUserReadOnlyExternalMeta:
   * translates the privilege-related fields of the read-only external meta into capabilities. When
   * that meta is null or the external side is unreachable, default privileges are returned. It can
   * never produce an admin — the role stays 'user'; this only decides what an ordinary user may do.
   */
  getUserPrivilege(subject: string): Promise<UserPrivilege>;
}

/**
 * 一个普通用户在 Mobius 里被允许的能力。具体有哪些键由只读外部 meta 决定，这里不写死。
 * What an ordinary user is allowed to do in Mobius. Which keys exist is decided by the read-only
 * external meta and is deliberately not fixed here.
 */
export interface UserPrivilege {
  /**
   * 用户 uuid = Supabase auth.users.id = 本地 users.auth_subject。两张 meta 表都用它做主键。
   * The user uuid = Supabase auth.users.id = the local users.auth_subject. Both meta tables use
   * it as their primary key.
   */
  subject: string;
  /**
   * 能力开关 / 限额等，键名来自只读外部 meta。永远不包含 role。
   * Capability flags, quotas and the like, keyed by names from the read-only external meta. Never
   * contains role.
   */
  capabilities: Record<string, unknown>;
  /**
   * 这份权限是从只读外部 meta 算出来的，还是因为拿不到 meta 而用的默认值。
   * Whether this was resolved from the read-only external meta or fell back to defaults because
   * the meta was unavailable.
   */
  source: 'external-readonly' | 'default';
  /**
   * 算出来的时间（ISO）。
   * When it was resolved (ISO timestamp).
   */
  resolvedAt: string;
}

/**
 * mobius_readonly_external_meta_in_supabase 或 mobius_readwrite_external_meta_in_supabase 的一行。
 * 表里有哪些列由那张表自己定，这里原样带出来。
 * One row of mobius_readonly_external_meta_in_supabase or mobius_readwrite_external_meta_in_supabase.
 * Which columns exist is decided by the table; they are carried over as-is.
 */
export interface ExternalMeta {
  /**
   * 用户 uuid = Supabase auth.users.id = 本地 users.auth_subject。两张 meta 表都用它做主键。
   * The user uuid = Supabase auth.users.id = the local users.auth_subject. Both meta tables use
   * it as their primary key.
   */
  subject: string;
  /**
   * 这一行的其它列，键就是 Supabase 里的列名。
   * The row's other columns, keyed by their Supabase column names.
   */
  data: Record<string, unknown>;
  /**
   * 表里有 updated_at / created_at 时带出来。
   * Present when the table has updated_at / created_at.
   */
  updatedAt?: string;
  createdAt?: string;
}

/**
 * 按配置选出实现，整个进程共用一个。
 * Pick the implementation from config; one instance per process.
 */
export declare function getLoginProvider(): LoginProvider;

/**
 * 这个用户名是不是必须走本地校验？是管理员就是。登录路由先问它，是就用本地 bcrypt，根本不调
 * authenticate。外部提供方不可用时，管理员照样能登录。
 * Must this username be verified locally? Yes if it is an admin. The login route asks this first
 * and, when true, uses local bcrypt and never calls authenticate. Admins can still log in while
 * the external provider is down.
 */
export declare function shouldAuthenticateLocally(username: string): Promise<boolean>;

/**
 * 管理中心现在能不能在本地建这个角色的账号？启用外部登录后：admin 可以，user 不可以。
 * 不可以时 message 里是给管理员看的解释（普通用户请去外部系统注册，注册完直接登录）。
 * local 模式下两个角色都可以。
 * May the admin center create a local account with this role right now? With external login
 * enabled: admin yes, user no. When not allowed, message holds the explanation to show the
 * admin (ordinary users register on the external side and then simply log in). In local mode
 * both roles are allowed.
 */
export declare function canCreateLocalAccount(role: 'admin' | 'user'): { allowed: boolean; message?: string };

/**
 * server.js 启动时调一次。启用了外部提供方但它不可用，进程直接退出。
 * Called once from server.js at startup. If an external provider is enabled but unusable,
 * the process exits.
 */
export declare function bootstrapAuth(): Promise<void>;

/**
 * 把外部的封禁同步到本地。放在 Users.findAuthById 里调，因为所有鉴权入口都经过这个函数，
 * 所以中间件、代理、调度器都不用改。管理员行没有 auth_subject，自然跳过。
 * Propagate an external ban to the local row. Called inside Users.findAuthById because every
 * auth entry point goes through that function, so middlewares, proxies and schedulers need no
 * change. Admin rows have no auth_subject and are skipped naturally.
 *
 * 它是同步的：先看缓存里这个用户有没有被封（缓存每个用户保留 5 分钟），过期了就在后台刷新一次，不阻塞请求。
 * It is synchronous: it reads whether this user is banned from a per-user cache (kept 5 minutes)
 * and, when stale, schedules one background refresh without blocking the request.
 *
 * 返回 true 表示这个用户被外部封了，调用方把他当作不存在。此时 token_version 已经 +1，
 * 他手里所有还没过期的 JWT 也一起作废。
 * Return true when the external side banned this user; the caller then treats the row as missing.
 * token_version has already been bumped, so every unexpired JWT the user holds is dead too.
 */
export declare function checkExternalBan(user: { id: string; auth_subject?: string | null; externally_banned_at?: string | null }): boolean;
