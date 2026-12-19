import { z } from 'zod';

/** Every scope an API key can carry (ARCHITECTURE section 5). `admin` implies all others. */
export const SCOPES = [
  'llm',
  'images',
  '3d',
  'sound',
  'video',
  'avatar',
  'voice',
  'decisions',
  /** The Training studio (`/v1/training/*`): datasets, fine-tuning runs, exports (docs/TRAINING.md). */
  'training',
  /** Blender + Cycles renders on the GPUs (`/v1/renders`, docs/RENDER.md). Runs scene scripts in a sandbox. */
  'render',
  'agents',
  'projects',
  'monitor:read',
  'keys:manage',
  /** Publish desktop app builds into `web.downloads_dir` (`PUT /api/system/downloads/{name}`). Nothing else. */
  'downloads:publish',
  'admin',
] as const;
export const ScopeSchema = z.enum(SCOPES);
export type Scope = z.infer<typeof ScopeSchema>;

/** Queue classes, highest first. */
export const PRIORITY_CLASSES = ['interactive', 'standard', 'batch'] as const;
export const PriorityClassSchema = z.enum(PRIORITY_CLASSES);
export type PriorityClass = z.infer<typeof PriorityClassSchema>;

/** 0 is the highest class. */
export function priorityRank(cls: PriorityClass): number {
  return PRIORITY_CLASSES.indexOf(cls);
}

/** The lower (less urgent) of two classes: a request may ask for less than its key allows, never more. */
export function clampPriority(requested: PriorityClass, ceiling: PriorityClass): PriorityClass {
  return priorityRank(requested) >= priorityRank(ceiling) ? requested : ceiling;
}

export const ROLES = ['owner', 'operator', 'viewer'] as const;
export const RoleSchema = z.enum(ROLES);
export type Role = z.infer<typeof RoleSchema>;

/** What a session of each role may do, expressed in key scopes so routes declare one requirement. */
export const ROLE_SCOPES: Record<Role, readonly Scope[]> = {
  owner: SCOPES,
  operator: ['llm', 'images', '3d', 'sound', 'video', 'avatar', 'voice', 'decisions', 'training', 'render', 'agents', 'projects', 'monitor:read', 'keys:manage'],
  viewer: ['monitor:read'],
};

export function scopesAllow(granted: readonly Scope[], needed: Scope): boolean {
  return granted.includes('admin') || granted.includes(needed);
}

const limit = z.number().int().min(0);

/** An API key as returned by the admin API. The secret is never part of it. */
export const ApiKeySchema = z.object({
  id: z.string(),
  /** First characters of the key (`mp_<id8>`), safe to display. */
  prefix: z.string(),
  last_four: z.string(),
  name: z.string(),
  scopes: z.array(ScopeSchema),
  /** Model allow-list; empty means every model. */
  models: z.array(z.string()),
  /** Requests per minute; 0 = unlimited. */
  rpm: limit,
  /** Tokens per minute; 0 = unlimited. */
  tpm: limit,
  /** Concurrent running requests; 0 = unlimited. */
  max_concurrent: limit,
  /** Tokens per calendar month (UTC); 0 = unlimited. */
  monthly_token_quota: limit,
  /** Generator jobs per UTC day; 0 = unlimited. */
  daily_job_quota: limit,
  priority: PriorityClassSchema,
  /** CIDR allow-list (IPv4 and IPv6); empty means any address. */
  ip_allow: z.array(z.string()),
  expires_at: z.number().nullable(),
  enabled: z.boolean(),
  legacy: z.boolean(),
  created_by: z.string().nullable(),
  /**
   * Only on a key made by another key (`created_by` `key:<id>`): false once a key above it was disabled, expired or
   * deleted, which stops this one too (requests get 401). Absent: not made by a key, nothing above it to check.
   */
  parent_active: z.boolean().optional(),
  created_at: z.number(),
  last_used_at: z.number().nullable(),
  note: z.string(),
});
export type ApiKey = z.infer<typeof ApiKeySchema>;

/** The editable fields of a key, without defaults: what a PATCH may carry. */
const apiKeyFields = {
  name: z.string().trim().min(1).max(64),
  scopes: z.array(ScopeSchema).min(1),
  models: z.array(z.string().min(1)),
  rpm: limit,
  tpm: limit,
  max_concurrent: limit,
  monthly_token_quota: limit,
  daily_job_quota: limit,
  priority: PriorityClassSchema,
  ip_allow: z.array(z.string().min(1)),
  expires_at: z.number().nullable(),
  enabled: z.boolean(),
  note: z.string().max(1000),
};

export const ApiKeyCreateSchema = z.object({
  ...apiKeyFields,
  models: apiKeyFields.models.default([]),
  rpm: limit.default(0),
  tpm: limit.default(0),
  max_concurrent: limit.default(0),
  monthly_token_quota: limit.default(0),
  daily_job_quota: limit.default(0),
  priority: PriorityClassSchema.default('standard'),
  ip_allow: apiKeyFields.ip_allow.default([]),
  expires_at: apiKeyFields.expires_at.default(null),
  enabled: z.boolean().default(true),
  note: apiKeyFields.note.default(''),
});
export type ApiKeyCreate = z.input<typeof ApiKeyCreateSchema>;

/** Only the fields present are changed; nothing falls back to a default. */
export const ApiKeyUpdateSchema = z.object(apiKeyFields).partial();
export type ApiKeyUpdate = z.input<typeof ApiKeyUpdateSchema>;

/** Returned once, by create and rotate. `key` is the only time the plaintext exists outside the client. */
export const ApiKeyWithSecretSchema = z.object({ key: z.string(), api_key: ApiKeySchema });
export type ApiKeyWithSecret = z.infer<typeof ApiKeyWithSecretSchema>;

// ---- accounts: priority, limits and access per user (docs/ACCOUNTS.md) ----

/** Highest (least urgent) queue rank. Rank orders requests inside a class: 0 is served first. */
export const USER_RANK_MAX = 9;
export const UserRankSchema = z.number().int().min(0).max(USER_RANK_MAX);

/** A new owner account's rank (first call), and everyone else's. */
export const DEFAULT_RANK: Record<Role, number> = { owner: 0, operator: 5, viewer: 5 };

/** A user's limits. 0 = unlimited. They cap the account as a whole: its web sessions and every key it made together. */
export const UserLimitsSchema = z.object({
  /** Generation requests per minute. */
  rpm: limit,
  /** Tokens per minute. */
  tpm: limit,
  /** Requests and jobs running at once. */
  max_concurrent: limit,
  /** Tokens per calendar month (UTC). */
  monthly_token_quota: limit,
  /** Generator jobs per UTC day. */
  daily_job_quota: limit,
});
export type UserLimits = z.infer<typeof UserLimitsSchema>;

export const UNLIMITED: UserLimits = { rpm: 0, tpm: 0, max_concurrent: 0, monthly_token_quota: 0, daily_job_quota: 0 };

/** What an owner decides for one account. Its API keys are held to all of it as well (the stricter of the two wins). */
export const UserAccessSchema = z.object({
  /** The highest queue class the user's requests (web chat, studios, agents) and keys get. */
  priority: PriorityClassSchema,
  /** Order inside a class, 0 first. The owner is 0 by default, everyone else 5. */
  rank: UserRankSchema,
  limits: UserLimitsSchema,
  /** Model allow-list; empty means every model. */
  models: z.array(z.string()),
  /**
   * The studios and areas the user may use, as scopes; null means everything the role allows. Never wider than the
   * role (an owner account always keeps every scope).
   */
  scopes: z.array(ScopeSchema).nullable(),
});
export type UserAccess = z.infer<typeof UserAccessSchema>;

/** Ready-made priority settings the Users page offers. The owner can still set class and rank by hand. */
export const PRIORITY_PRESETS = [
  { id: 'first', label: 'First call', priority: 'interactive', rank: 0, help: 'Served before everyone else waiting in the same class. The owner, by default.' },
  { id: 'vip', label: 'VIP', priority: 'interactive', rank: 2, help: 'Ahead of normal users, behind first call.' },
  { id: 'normal', label: 'Normal', priority: 'interactive', rank: 5, help: 'The default for new users.' },
  { id: 'background', label: 'Background', priority: 'batch', rank: 9, help: 'Runs when nobody else needs the GPU (batch class, last in it).' },
] as const satisfies readonly { id: string; label: string; priority: PriorityClass; rank: number; help: string }[];
export type PriorityPresetId = (typeof PRIORITY_PRESETS)[number]['id'];

/** The preset matching a class and rank, or null (custom). */
export function priorityPresetOf(access: Pick<UserAccess, 'priority' | 'rank'>): PriorityPresetId | null {
  return PRIORITY_PRESETS.find((preset) => preset.priority === access.priority && preset.rank === access.rank)?.id ?? null;
}

/** The scopes a user may use: the role's, narrowed by the account's own list (an owner always keeps every scope). */
export function userScopes(user: { role: Role; access?: Pick<UserAccess, 'scopes'> | undefined }): readonly Scope[] {
  const role = ROLE_SCOPES[user.role];
  const own = user.access?.scopes;
  if (user.role === 'owner' || !own) return role;
  return role.filter((scope) => own.includes(scope));
}

/** The default access of a new account of `role`. */
export function defaultAccess(role: Role): UserAccess {
  return { priority: 'interactive', rank: DEFAULT_RANK[role], limits: { ...UNLIMITED }, models: [], scopes: null };
}

export const UserSchema = z.object({
  id: z.string(),
  username: z.string(),
  role: RoleSchema,
  totp_enabled: z.boolean(),
  created_at: z.number(),
  last_login_at: z.number().nullable(),
  disabled: z.boolean(),
  /**
   * The password was handed to this user (made by `create-owner` from stdin or the environment, by an admin, or by a
   * reset): until they choose their own, a session may only read `me`, sign out, change the password and manage the
   * recovery email (everything else answers 403 `password_change_required`).
   */
  must_change_password: z.boolean(),
  /** The verified recovery email address, or null. An address waiting for its code is not shown here. */
  email: z.string().nullable(),
  /** When `email` was verified (epoch seconds). */
  email_verified_at: z.number().nullable(),
  /** Unused two-factor backup codes (0 when two-factor is off). */
  backup_codes_left: z.number().int().min(0),
  /** Priority, limits, models and scopes the owner set for this account. Absent from servers before accounts. */
  access: UserAccessSchema.optional(),
  /** When the account was disabled (epoch seconds), or null. */
  disabled_at: z.number().nullable().optional(),
});
export type User = z.infer<typeof UserSchema>;

/** `PATCH /api/auth/users/:id`: only the fields present change. */
export const UserUpdateSchema = z.strictObject({
  role: RoleSchema.optional(),
  /** true disables the account: it cannot sign in, its sessions end and its keys stop working until it is enabled. */
  disabled: z.boolean().optional(),
  priority: PriorityClassSchema.optional(),
  rank: UserRankSchema.optional(),
  limits: UserLimitsSchema.partial().optional(),
  models: z.array(z.string().trim().min(1).max(200)).max(200).optional(),
  scopes: z.array(ScopeSchema).nullable().optional(),
});
export type UserUpdate = z.input<typeof UserUpdateSchema>;

/** What a user used against their limits right now. */
export const UserUsageSchema = z.object({ month_tokens: z.number(), day_jobs: z.number(), running: z.number() });
export type UserUsage = z.infer<typeof UserUsageSchema>;

/** `GET /api/auth/users`: every account, with what each used so far this month and day. */
export const UserListSchema = z.object({ users: z.array(UserSchema), usage: z.record(z.string(), UserUsageSchema).optional() });
export type UserList = z.infer<typeof UserListSchema>;

/**
 * `GET /api/auth/users/:id/impact`: what deleting the account would do. Keys it made (and keys those made) stop working
 * at once; with `delete_keys` they are removed too. Its waiting and running jobs are cancelled. Finished jobs, their
 * files and its usage history stay (they show as made by a removed user). Its sessions, chat history and preferences go.
 */
export const UserImpactSchema = z.object({
  user_id: z.string(),
  keys: z.object({ total: z.number(), enabled: z.number() }),
  jobs: z.object({ active: z.number(), finished: z.number() }),
  agent_sessions: z.number(),
  schedules: z.number(),
  webhooks: z.number(),
  last_owner: z.boolean(),
});
export type UserImpact = z.infer<typeof UserImpactSchema>;

/** `DELETE /api/auth/users/:id` body (optional). */
export const UserDeleteSchema = z.object({ delete_keys: z.boolean().default(false) });

/** A two-factor backup code as typed: letters and digits, dashes and spaces ignored. */
export const BackupCodeInputSchema = z.string().trim().min(8).max(32);

export const LoginRequestSchema = z.object({
  username: z.string().min(1).max(64),
  password: z.string().min(1).max(1024),
  totp: z.string().regex(/^\d{6}$/).optional(),
  /** One of the account's single-use backup codes, in place of `totp`. */
  backup_code: BackupCodeInputSchema.optional(),
  /** A passkey assertion in place of `totp` (SEC-F04): the challenge the 401 `passkey_required` answer gave, and the browser's answer. */
  passkey: z.lazy(() => PasskeyAssertionSchema).optional(),
});
export type LoginRequest = z.infer<typeof LoginRequestSchema>;

// ---------------------------------------------------------------- passkeys (SEC-F04) and sessions (SEC-F03)

/**
 * What the browser's WebAuthn call returned, as JSON (`@simplewebauthn/browser`). Checked in depth by the server's
 * WebAuthn library; here only its outline, and a size bound per field.
 */
const b64url = z.string().max(16_384).regex(/^[A-Za-z0-9_-]*={0,2}$/);
export const WebAuthnResponseSchema = z.looseObject({
  id: b64url,
  rawId: b64url,
  type: z.literal('public-key'),
  response: z.looseObject({ clientDataJSON: b64url }),
  clientExtensionResults: z.looseObject({}).default({}),
  authenticatorAttachment: z.string().max(32).optional(),
});

export const PasskeyAssertionSchema = z.object({
  challenge_id: z.string().min(8).max(64),
  response: WebAuthnResponseSchema,
});
export type PasskeyAssertion = z.infer<typeof PasskeyAssertionSchema>;

/** A registered passkey as the account page lists it. Only public facts: no key material. */
export interface Passkey {
  id: string;
  name: string;
  /** The host name (relying-party id) it works on. */
  rp_id: string;
  /** `multi_device`: synced (a phone or password manager); `single_device`: bound to one security key or computer. */
  device_type: 'multi_device' | 'single_device' | null;
  backed_up: boolean;
  created_at: number;
  last_used_at: number | null;
}
export interface PasskeyList {
  passkeys: Passkey[];
  /** `settings.auth.passkeys`. */
  mode: 'off' | 'second_factor' | 'passwordless';
}

/** Start registering a passkey: the current password (and a TOTP code when two-factor is on), like other security changes. */
export const PasskeyRegisterOptionsSchema = z.object({
  current_password: z.string().min(1).max(1024),
  totp: z.string().regex(/^\d{6}$/).optional(),
  backup_code: BackupCodeInputSchema.optional(),
});
export const PasskeyRegisterSchema = z.object({
  challenge_id: z.string().min(8).max(64),
  name: z.string().trim().min(1).max(64),
  response: WebAuthnResponseSchema,
});
export const PasskeyRemoveSchema = PasskeyRegisterOptionsSchema;

/** The options to hand to the browser (`startRegistration` / `startAuthentication`), and the id to send back. */
export interface PasskeyChallenge {
  challenge_id: string;
  options: Record<string, unknown>;
}

/** One sign-in session (`GET /api/auth/sessions`). `id` is a public handle, never the cookie. */
export interface AuthSession {
  id: string;
  user_id: string;
  /** Present when an owner lists every user's sessions. */
  username?: string;
  created_at: number;
  expires_at: number;
  last_seen_at: number;
  ip: string | null;
  user_agent: string | null;
  /** The session this request was made with. */
  current: boolean;
}
export interface AuthSessionList {
  sessions: AuthSession[];
  /** `settings.auth.session_idle_s` (0 = none). */
  idle_s: number;
}

/**
 * What the signed-in user still has to do before the app is theirs. `must_change_password` and `totp_step` are
 * enforced by the server;
 * `email_step` is the "add a recovery email" step the web UI shows owners (`settings.auth.require_owner_email`).
 * - `none`: nothing to do.
 * - `due`: an owner without a verified recovery email. With outgoing mail configured the step cannot be skipped
 *   (unless sending fails); without it, it can be skipped until mail is set up (`POST /api/auth/email/skip`).
 */
export const AccountStateSchema = z.object({
  must_change_password: z.boolean(),
  /**
   * `due`: `settings.auth.require_totp` covers this user and two-factor sign-in is off. The server answers 403
   * `totp_setup_required` on every route but sign-out, `me`, the password change and TOTP enrolment until it is on.
   * Absent from servers older than this field.
   */
  totp_step: z.enum(['none', 'due']).optional(),
  email_step: z.enum(['none', 'due']),
  /** Outgoing mail is enabled and complete (`settings.mail`), so codes can be sent. */
  mail_configured: z.boolean(),
});
export type AccountState = z.infer<typeof AccountStateSchema>;

/** `csrf` must be echoed in `X-MoonPie-CSRF` on every state-changing request made with the session cookie. */
export const SessionInfoSchema = z.object({ user: UserSchema, csrf: z.string(), expires_at: z.number(), account: AccountStateSchema });
export type SessionInfo = z.infer<typeof SessionInfoSchema>;

export const PasswordChangeSchema = z.object({
  current_password: z.string().min(1),
  new_password: z.string().min(10).max(1024),
});
export type PasswordChange = z.infer<typeof PasswordChangeSchema>;

export const UserCreateSchema = z.object({
  username: z.string().trim().regex(/^[a-zA-Z0-9._-]{2,64}$/, 'letters, digits, dot, dash and underscore; 2 to 64 characters'),
  password: z.string().min(10).max(1024),
  role: RoleSchema,
  /** The new user must choose their own password at first sign-in. On by default: the admin chose this one. */
  must_change_password: z.boolean().default(true),
});
export type UserCreate = z.input<typeof UserCreateSchema>;

/** `POST /api/auth/users/:id/password` (admin): a new password for someone else. They must change it at next sign-in. */
export const AdminPasswordResetSchema = z.object({
  new_password: z.string().min(10).max(1024),
  /** Default true. */
  must_change_password: z.boolean().default(true),
});
export type AdminPasswordReset = z.input<typeof AdminPasswordResetSchema>;

export const TotpSetupSchema = z.object({ secret: z.string(), otpauth_url: z.string() });
export type TotpSetup = z.infer<typeof TotpSetupSchema>;

/**
 * `POST /api/auth/totp/setup` body: the current password. Enrolling an authenticator ends the account's other
 * sessions and becomes a second factor, so a stolen session cookie alone must not be able to do it.
 */
export const TotpSetupRequestSchema = z.object({ current_password: z.string().min(1).max(1024) });
export type TotpSetupRequest = z.infer<typeof TotpSetupRequestSchema>;

/** How many backup codes TOTP enrolment (and regeneration) hands out. */
export const BACKUP_CODE_COUNT = 10;

/**
 * `POST /api/auth/totp/enable` and `POST /api/auth/totp/backup-codes`: single-use codes that stand in for the
 * authenticator app (at sign-in and in account recovery). Shown this once; only their hashes are stored.
 */
export const BackupCodesSchema = z.object({ backup_codes: z.array(z.string()) });
export type BackupCodes = z.infer<typeof BackupCodesSchema>;

/** `POST /api/auth/totp/backup-codes`: new codes replace every old one; needs the current password. */
export const BackupCodesRegenerateSchema = z.object({ password: z.string().min(1).max(1024) });

// ---- recovery email ----

/** Minutes an email code or link is valid. */
export const EMAIL_CODE_TTL_MIN = 15;

/**
 * The symbols of an emailed code: digits and capitals without the look-alikes 0, 1, I and O (32 symbols, 5 bits each).
 * A code is 8 of them (40 bits), shown as `XXXX-XXXX`; it is typed case-insensitively, dashes and spaces ignored.
 */
export const EMAIL_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
export const EMAIL_CODE_LENGTH = 8;

/** An emailed code as typed -> its canonical form: capitals, no dashes or spaces (`abcd-efgh` -> `ABCDEFGH`). */
export function normalizeEmailCode(typed: string): string {
  return typed.replace(/[\s-]+/g, '').toUpperCase();
}

/** Is this (normalized) text a well-formed emailed code? */
export function isEmailCode(text: string): boolean {
  return text.length === EMAIL_CODE_LENGTH && [...text].every((c) => EMAIL_CODE_ALPHABET.includes(c));
}

/** `ABCDEFGH` -> `ABCD-EFGH`, the way the email shows it. */
export function formatEmailCode(code: string): string {
  return code.length === EMAIL_CODE_LENGTH ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
}

/**
 * An emailed code in a request body: normalized, then checked. A 6-digit code (the format before 2026-12) is refused
 * with a message that says to ask for a new one.
 */
export const EmailCodeInputSchema = z
  .string()
  .trim()
  .max(32)
  .transform(normalizeEmailCode)
  .superRefine((value, check) => {
    if (isEmailCode(value)) return;
    check.addIssue({
      code: 'custom',
      message: /^\d{6}$/.test(value)
        ? 'email codes are now 8 letters and digits (like ABCD-EFGH); this 6-digit code is from before an upgrade: ask for a new one'
        : 'the 8-character code from the email (like ABCD-EFGH)',
    });
  });

/**
 * `POST /api/auth/email`: set or change the recovery address. It takes effect once the code sent to it is entered.
 * The address can reset the password, so changing it needs the current password, and a current authenticator code
 * (`totp`) when two-factor sign-in is on: a stolen session cookie alone must not be able to name a new mailbox.
 */
export const EmailSetSchema = z.object({
  email: z.string().trim().max(254).pipe(z.email()),
  current_password: z.string().min(1).max(1024),
  totp: z.string().trim().regex(/^\d{6}$/, 'the 6-digit code from your authenticator app').optional(),
});
export type EmailSet = z.infer<typeof EmailSetSchema>;

/** `POST /api/auth/totp/disable`: the password and a current authenticator code (or a backup code). */
export const TotpDisableSchema = z.object({
  password: z.string().min(1).max(1024),
  totp: z.string().trim().regex(/^\d{6}$/, 'the 6-digit code from your authenticator app').optional(),
  backup_code: z.string().trim().min(8).max(32).optional(),
});
export type TotpDisable = z.infer<typeof TotpDisableSchema>;

/** Hours after a recovery address is set or changed during which it cannot be used to reset the password. */
export const RECOVERY_EMAIL_HOLD_H = 72;

/** The answer to `POST /api/auth/email`: where the code went and when another may be asked for. */
export const EmailCodeSentSchema = z.object({
  sent_to: z.string(),
  expires_at: z.number(),
  /** Seconds until a new code may be requested. */
  resend_after_s: z.number().int().min(0),
});
export type EmailCodeSent = z.infer<typeof EmailCodeSentSchema>;

/** `POST /api/auth/email/verify`: the 8-character code from the email (`EmailCodeInputSchema`), or the token of its link. */
export const EmailVerifySchema = z
  .object({ code: EmailCodeInputSchema.optional(), token: z.string().trim().min(16).max(128).optional() })
  .refine((value) => Boolean(value.code) !== Boolean(value.token), { message: 'send either code or token' });
export type EmailVerify = z.infer<typeof EmailVerifySchema>;

/** `DELETE /api/auth/email`: remove the recovery address; needs the current password. */
export const EmailRemoveSchema = z.object({ password: z.string().min(1).max(1024) });

// ---- account recovery ----

/** `POST /api/auth/recover`: start recovery. `login` is a user name or an email address (`username` / `email` work too). */
export const RecoverRequestSchema = z
  .object({ login: z.string().trim().min(1).max(254).optional(), username: z.string().trim().min(1).max(254).optional(), email: z.string().trim().min(1).max(254).optional() })
  .transform((value) => ({ login: value.login ?? value.username ?? value.email ?? '' }))
  .refine((value) => value.login.length > 0, { message: 'give a user name or an email address' });
export type RecoverRequest = z.input<typeof RecoverRequestSchema>;

/** `POST /api/auth/recover` always answers 202 with this, whether or not the account exists or has an address. */
export const RecoverAcceptedSchema = z.object({ status: z.literal('accepted'), message: z.string() });
export type RecoverAccepted = z.infer<typeof RecoverAcceptedSchema>;

/**
 * `POST /api/auth/recover/complete`: the email proof (`token` from the link, or `login` + the 8-character `code`), the new
 * password, and, when the account has two-factor sign-in, a current `totp` code or one `backup_code`.
 */
export const RecoverCompleteSchema = z
  .object({
    token: z.string().trim().min(16).max(128).optional(),
    login: z.string().trim().min(1).max(254).optional(),
    code: EmailCodeInputSchema.optional(),
    new_password: z.string().min(10).max(1024),
    totp: z.string().trim().regex(/^\d{6}$/).optional(),
    backup_code: BackupCodeInputSchema.optional(),
  })
  .refine((value) => Boolean(value.token) || (Boolean(value.login) && Boolean(value.code)), { message: 'send the token from the email link, or login and code' });
export type RecoverComplete = z.input<typeof RecoverCompleteSchema>;

/** One item of a legacy key import (cutover). The plaintext is hashed and discarded. */
export const LegacyKeyImportItemSchema = z.object({
  plaintext: z.string().min(8),
  scopes: z.array(ScopeSchema).min(1),
  name: z.string().min(1).max(64),
});
export type LegacyKeyImportItem = z.infer<typeof LegacyKeyImportItemSchema>;

export const HEADER_CSRF = 'x-moonpie-csrf';
export const HEADER_PRIORITY = 'x-moonpie-priority';
export const HEADER_QUEUE_POSITION = 'x-moonpie-queue-position';
export const HEADER_REQUEST_ID = 'x-moonpie-request-id';
export const HEADER_SETUP_TOKEN = 'x-moonpie-setup-token';
export const SESSION_COOKIE = 'moonpie_session';

/** Largest `preferences` object a user may store, as JSON bytes. */
export const USER_PREFERENCES_MAX_BYTES = 16 * 1024;

/**
 * `GET` and `PUT /api/auth/preferences`: the signed-in user's own preferences. The server stores the object as it
 * is (it follows the user across browsers) and never interprets it; clients keep their settings under their own key
 * (the web UI and the desktop app use `theme`).
 */
export const UserPreferencesSchema = z.object({ preferences: z.record(z.string(), z.unknown()) });
export type UserPreferences = z.infer<typeof UserPreferencesSchema>;

/**
 * `GET /api/auth/whoami`: the credential the request was made with, so a client can tell what it may do without
 * probing routes. Never holds the secret, its hash, the CSRF token or the session id.
 */
export const WhoAmISchema = z.object({
  /** `key`: an API key. `session`: a signed-in user (cookie; `full` listeners only). */
  kind: z.enum(['key', 'session']),
  /** The key id (`<id8>`), or the user id. */
  id: z.string(),
  /** The key's name, or the username. */
  name: z.string(),
  /** Null for a key. */
  role: RoleSchema.nullable(),
  /** What it may call. `admin` implies every other scope. */
  scopes: z.array(ScopeSchema),
  /** The highest queue class its requests get. */
  priority: PriorityClassSchema,
  /** Model allow-list; empty means every model. */
  models: z.array(z.string()),
  /** 0 = unlimited. */
  limits: z.object({ rpm: limit, tpm: limit, max_concurrent: limit, monthly_token_quota: limit, daily_job_quota: limit }),
  /** What counts against the quotas right now. */
  usage: z.object({ month_tokens: z.number(), day_jobs: z.number() }),
  /**
   * The user account behind the credential (the signed-in user, or the person whose key made this key), with the
   * limits the owner set for it: they hold the whole account, keys included. Null for a key no account stands behind.
   */
  account: z
    .object({ id: z.string(), username: z.string(), role: RoleSchema, priority: PriorityClassSchema, rank: UserRankSchema, limits: UserLimitsSchema, models: z.array(z.string()), usage: UserUsageSchema })
    .nullable()
    .optional(),
  /** CIDR allow-list of a key; empty means any address. */
  ip_allow: z.array(z.string()),
  expires_at: z.number().nullable(),
  legacy: z.boolean(),
  /**
   * Caps the server's policy puts on this credential beyond its scopes, by feature area. `agents` (when the server
   * runs agents): `max_mode`, `default_mode`, `max_turns`, `max_concurrent`, `max_projects`, `fleet_max_tasks`,
   * `fleet_max_concurrency`.
   */
  policy: z.record(z.string(), z.record(z.string(), z.unknown())),
  /** The listener profile the request arrived on, and the server it reached. */
  server: z.object({ version: z.string(), profile: z.string() }),
  /**
   * The caller's address as the server sees it: what `ip_allow`, the per-address limits and the audit log use.
   * `forwarded`: taken from a trusted proxy's header (`settings.network.trusted_proxies`); `https`: the proxy said the
   * original request was HTTPS.
   */
  client: z.object({ ip: z.string(), forwarded: z.boolean(), https: z.boolean() }).optional(),
});
export type WhoAmI = z.infer<typeof WhoAmISchema>;
