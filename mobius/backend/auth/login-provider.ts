/**
 * Abstract login layer — interface declarations only, no implementation.
 *
 * Purpose: routes/auth.ts calls the selected implementation for ordinary users and gets back a
 * local users row. The login route never knows which concrete implementation is active.
 *
 * Hard rules:
 *   1. Admins always authenticate locally. Accounts with role='admin' never go through an
 *      external implementation, never touch an external system and are never linked externally.
 *   2. External accounts are read-only from Mobius's perspective. Mobius never creates accounts,
 *      changes passwords or bans anyone in an external system; account lifecycle is managed on
 *      the external side. Two optional meta rows belong to the external side and to Mobius.
 *   3. With a non-local implementation enabled, the admin center cannot create ordinary users
 *      (they register externally and log in themselves); only admins may be created. The admin
 *      UI explains this reason; see canCreateLocalAccount.
 *
 * External users can never become admins: a row created on first login is always role='user'.
 * Linking an external account to an existing admin row is treated as a configuration error and
 * authenticate refuses it.
 *
 * The implementation is selected once at process start by USE_CLOUD_USER_DATABASE_IMPL. The
 * selected module lives under backend/auth and exports createLoginProvider(). Local runs on the
 * local users.password_hash; external implementations delegate identity verification out of
 * process. Nothing switches implementations at runtime.
 *
 * Two local users columns are involved: auth_subject (external account id) and auth_email
 * (external login name). Bans live in the local user_bans table (repositories/user-bans.ts) and
 * are checked by the login route and findAuthById; token revocation still uses token_version.
 */

/**
 * Why authenticate failed. The login route maps these onto the responses it has always returned.
 */
export type AuthenticateFailure = 'invalid' | 'banned' | 'not_allowed' | 'unavailable';

export type AuthenticateResult =
  | { ok: true; user: any; created: boolean }
  | { ok: false; reason: AuthenticateFailure };

/** Generic HTTP result for interactive external-login route handlers. */
export interface ExternalHttpResult {
  status?: number;
  redirect?: string;
  json?: unknown;
  headers?: Record<string, string>;
}

/** Inputs accepted by GET /api/auth/external/start. */
export interface ExternalStartParams {
  client?: unknown;
  state?: unknown;
  code_challenge?: unknown;
  redirect_uri?: unknown;
  mode?: unknown;
}

/** Inputs accepted by GET /api/auth/external/callback. */
export interface ExternalCallbackParams {
  code?: unknown;
  state?: unknown;
}

/** Inputs accepted by POST /api/auth/external/exchange. */
export interface ExternalExchangeParams {
  code?: unknown;
  code_verifier?: unknown;
  state?: unknown;
  server_id?: unknown;
}

/** Normalized identity returned by an external provider after a successful code exchange. */
export interface ExternalIdentity {
  subject: string;
  phone: string;
  username?: string;
  displayName?: string;
}

export type ExternalExchangeResult =
  | { ok: true; identity: ExternalIdentity }
  | { ok: false; status: number; json?: unknown };

export interface LoginProvider {
  /** Runtime implementation name from USE_CLOUD_USER_DATABASE_IMPL. */
  readonly kind: string;
  /** True only for the local implementation. */
  readonly isLocal: boolean;
  /** True when ordinary users authenticate through an interactive external redirect flow. */
  readonly interactiveLogin: boolean;
  /** True when the provider can verify a password again for sensitive actions. */
  readonly supportsPasswordReauth: boolean;
  /** Client-facing identifier for the interactive external login provider, if any. */
  readonly externalLoginProvider: string | null;
  /** Client-facing action label for the interactive external login button, if any. */
  readonly externalLoginLabel: string | null;
  /** Hash fragment key used to return the one-time authorization code to the web client. */
  readonly callbackCodeKey: string | null;
  /** Message shown when an ordinary user tries password login under an interactive provider. */
  readonly passwordLoginDisabledMessage: string | null;
  /** Message shown when an externally managed user tries to change password in Mobius. */
  readonly externalPasswordMessage: string | null;
  /** Message shown when an external identity did not supply a usable username. */
  readonly usernameRequiredMessage: string | null;

  /**
   * Check at startup that the login provider is usable. If an external provider is enabled and
   * this check fails, do not start.
   */
  health(): Promise<{ ok: true; detail: string } | { ok: false; reason: string }>;

  /**
   * Verify a non-admin user's username and password and return the matching local users row.
   * Admins do not go through here (see shouldAuthenticateLocally).
   *
   * A wrong password is not an exception: return ok:false. Return 'banned' when the external
   * system says the account is disabled; return 'unavailable' when it cannot be reached and the
   * caller answers 503. If the resolved local row turns out to be an admin, return invalid.
   */
  authenticate(username: string, password: string): Promise<AuthenticateResult>;

  /**
   * Read this user's read-only external meta row, keyed by subject.
   * Return null when there is none or the implementation has no external table.
   */
  getUserReadOnlyExternalMeta(subject: string): Promise<ExternalMeta | null>;

  /**
   * Read this user's read-write external meta row, keyed by subject.
   * Return null when there is none or the implementation has no external table.
   */
  getUserReadWriteExternalMeta(subject: string): Promise<ExternalMeta | null>;

  /**
   * Write this user's read-write external meta row (update if present, insert otherwise) and
   * return the row as written. Implementations without an external table throw.
   */
  setUserReadWriteExternalMeta(subject: string, data: Record<string, unknown>): Promise<ExternalMeta>;

  /**
   * Resolve this ordinary user's privileges inside Mobius from the read-only external meta.
   * It can never produce an admin — role stays 'user'; this only decides ordinary-user limits.
   */
  getUserPrivilege(subject: string): Promise<UserPrivilege>;

  /* ── Interactive external-login hooks (optional) ── */

  /** Build the external authorization URL or return a validation error. */
  startExternalLogin?(params: ExternalStartParams): ExternalHttpResult;
  /** Validate the provider callback and redirect back to the web client with the code. */
  completeExternalCallback?(params: ExternalCallbackParams): ExternalHttpResult;
  /** Exchange a one-time authorization code for a normalized identity. */
  exchangeExternalLogin?(params: ExternalExchangeParams): Promise<ExternalExchangeResult>;
  /** Verify the provider-to-provider partner credential on username-check requests. */
  verifyPartnerAuthorization?(authorization: string | undefined): boolean;
  /** True when a verified phone number is pre-approved by the provider configuration. */
  isPreApprovedPhone?(phone: string | undefined): boolean;
}

/**
 * What an ordinary user is allowed to do in Mobius. Which keys exist is decided by the read-only
 * external meta and is deliberately not fixed here.
 */
export interface UserPrivilege {
  /** The user uuid = local users.auth_subject; both meta tables use it as their primary key. */
  subject: string;
  /** Capability flags, quotas and the like, keyed by names from the read-only external meta. */
  capabilities: Record<string, unknown>;
  /** Whether this came from external meta or fell back to defaults. */
  source: 'external-readonly' | 'default';
  /** When it was resolved (ISO timestamp). */
  resolvedAt: string;
}

/** One row of an external meta table; columns are carried over as-is. */
export interface ExternalMeta {
  /** The user uuid = local users.auth_subject; both meta tables use it as their primary key. */
  subject: string;
  /** The row's other columns, keyed by their column names. */
  data: Record<string, unknown>;
  /** Present when the table has updated_at / created_at. */
  updatedAt?: string;
  createdAt?: string;
}

/** Pick the implementation from config; one instance per process. */
export declare function getLoginProvider(): LoginProvider;

/**
 * Must this username be verified locally? Yes if it is an admin. The login route asks this first
 * and, when true, uses local bcrypt and never calls authenticate. Admins can still log in while
 * an external provider is down.
 */
export declare function shouldAuthenticateLocally(username: string): Promise<boolean>;

/**
 * May the admin center create a local account with this role right now? With external login
 * enabled: admin yes, user no. When not allowed, message explains why. In local mode both roles
 * are allowed.
 */
export declare function canCreateLocalAccount(role: 'admin' | 'user'): { allowed: boolean; message?: string };

/**
 * Called once from server.js at startup. If an external provider is enabled but unusable, the
 * process exits.
 */
export declare function bootstrapAuth(): Promise<void>;
