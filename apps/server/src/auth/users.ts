import { randomBytes } from 'node:crypto';
import { BACKUP_CODE_COUNT, DEFAULT_RANK, ROLE_SCOPES, UserUpdateSchema, type PriorityClass, type Role, type Scope, type User, type UserAccess, type UserUpdate } from '@moonpie/shared';
import type { Secrets } from '../config/secrets.js';
import type { Database } from '../db/database.js';
import { ApiError } from '../http/errors.js';
import { hashPassword, randomId, verifyPassword } from '../util/crypto.js';
import { nowS } from '../util/misc.js';
import { generateTotpSecret, otpauthUrl, verifyTotp } from '../util/totp.js';

interface UserRow {
  id: string;
  username: string;
  password_hash: string;
  role: Role;
  totp_secret: string | null;
  totp_enabled: number;
  totp_last_step: number;
  disabled: number;
  created_at: number;
  last_login_at: number | null;
  must_change_password: number;
  email: string | null;
  email_verified_at: number | null;
  email_prompt_skipped: string | null;
  password_changed_at: number | null;
  priority: PriorityClass | null;
  queue_rank: number | null;
  rpm: number;
  tpm: number;
  max_concurrent: number;
  monthly_token_quota: number;
  daily_job_quota: number;
  models: string;
  scopes: string | null;
  disabled_at: number | null;
  [key: string]: unknown;
}

function parseList(text: string | null | undefined): string[] | null {
  if (text === null || text === undefined) return null;
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : null;
  } catch {
    return null;
  }
}

/** The account settings of a row; columns an older database lacks read as the role's defaults. */
export function accessOf(row: Partial<UserRow> & { role: Role }): UserAccess {
  const scopes = parseList(row.scopes);
  return {
    priority: row.priority ?? 'interactive',
    rank: row.queue_rank ?? DEFAULT_RANK[row.role],
    limits: {
      rpm: row.rpm ?? 0,
      tpm: row.tpm ?? 0,
      max_concurrent: row.max_concurrent ?? 0,
      monthly_token_quota: row.monthly_token_quota ?? 0,
      daily_job_quota: row.daily_job_quota ?? 0,
    },
    models: parseList(row.models) ?? [],
    scopes: row.role === 'owner' ? null : scopes ? (ROLE_SCOPES[row.role].filter((scope) => scopes.includes(scope)) as Scope[]) : null,
  };
}

/** What `UserStore.update` changed, field by field (`[before, after]`), for the audit log. */
export type UserChanges = Partial<Record<'role' | 'disabled' | 'priority' | 'rank' | 'limits' | 'models' | 'scopes', [unknown, unknown]>>;

/** Letters and digits of a backup code: no 0/o, 1/l/i, so a code read off paper is typed right. */
const BACKUP_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

/** `xxxx-xxxx-xx`: 10 characters of a 31-letter alphabet, about 49 bits. */
export function generateBackupCode(): string {
  const bytes = randomBytes(10);
  let code = '';
  for (let i = 0; i < 10; i += 1) code += BACKUP_ALPHABET[(bytes[i] as number) % BACKUP_ALPHABET.length];
  return `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}`;
}

/** A backup code as typed, reduced to what is hashed: lower case, without dashes and spaces. */
export function normalizeBackupCode(code: string): string {
  return code.toLowerCase().replace(/[\s-]/g, '');
}

export type CredentialResult =
  | { ok: true; user: User; usedBackupCode: boolean; usedPasskey?: boolean }
  | { ok: false; reason: 'bad_credentials' | 'totp_required' | 'totp_invalid' | 'passkey_required' | 'passkey_invalid' | 'disabled'; userId?: string };

/** A second factor: a TOTP code, a backup code, or (SEC-F04) a passkey assertion checked by the caller. */
export interface SecondFactor {
  totp?: string;
  backupCode?: string;
  /** Verifies a passkey assertion for the user the password belongs to. Given: it is the second factor, in place of TOTP. */
  passkey?: (userId: string) => Promise<boolean>;
  /** Does this user have a passkey that `settings.auth.passkeys` asks for after the password? */
  passkeyEnrolled?: (userId: string) => boolean;
}

export class UserStore {
  /** Verified against when the username is unknown, so both paths cost one scrypt. */
  private dummyHash: Promise<string> | null = null;

  constructor(
    private readonly db: Database,
    private readonly secrets: Secrets,
  ) {}

  private toUser(row: UserRow): User {
    return {
      id: row.id,
      username: row.username,
      role: row.role,
      totp_enabled: row.totp_enabled === 1,
      created_at: row.created_at,
      last_login_at: row.last_login_at,
      disabled: row.disabled === 1,
      must_change_password: row.must_change_password === 1,
      email: row.email_verified_at ? row.email : null,
      email_verified_at: row.email ? row.email_verified_at : null,
      backup_codes_left: row.totp_enabled === 1 ? this.backupCodesLeft(row.id) : 0,
      access: accessOf(row),
      disabled_at: row.disabled === 1 ? (row.disabled_at ?? null) : null,
    };
  }

  /** Enabled owner accounts. */
  enabledOwners(): number {
    return this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM users WHERE role = 'owner' AND disabled = 0")?.n ?? 0;
  }

  /**
   * Change an account: role, enabled, priority, rank, limits, models, scopes. Refuses (409) to leave the server without
   * an enabled owner. Scopes are kept inside the role (an owner keeps every scope). Returns the user and what changed.
   */
  update(id: string, input: UserUpdate): { user: User; changes: UserChanges } {
    const patch = UserUpdateSchema.parse(input);
    const row = this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', id);
    if (!row) throw new ApiError(404, 'not_found', 'no such user');
    const before = this.toUser(row);
    const access = before.access as UserAccess;
    const role = patch.role ?? row.role;
    const disabled = patch.disabled ?? row.disabled === 1;
    const wasActiveOwner = row.role === 'owner' && row.disabled === 0;
    if (wasActiveOwner && (role !== 'owner' || disabled) && this.enabledOwners() <= 1) {
      throw new ApiError(409, 'conflict', 'this is the last enabled owner: make another account an owner first');
    }
    if (patch.scopes) {
      const outside = patch.scopes.filter((scope) => !ROLE_SCOPES[role].includes(scope));
      if (outside.length) throw new ApiError(400, 'invalid_request', `scopes: the ${role} role does not have ${outside.join(', ')}`);
    }
    const limits = { ...access.limits, ...Object.fromEntries(Object.entries(patch.limits ?? {}).filter(([, value]) => value !== undefined)) };
    // A rank or class left at the role's default (NULL) follows the role when it changes.
    const priority = patch.priority ?? row.priority;
    const rank = patch.rank ?? row.queue_rank;
    const models = patch.models ?? access.models;
    const scopes = patch.scopes !== undefined ? patch.scopes : parseList(row.scopes);
    this.db.run(
      `UPDATE users SET role = ?, disabled = ?, disabled_at = ?, priority = ?, queue_rank = ?, rpm = ?, tpm = ?, max_concurrent = ?,
         monthly_token_quota = ?, daily_job_quota = ?, models = ?, scopes = ? WHERE id = ?`,
      role,
      disabled ? 1 : 0,
      disabled ? (row.disabled === 1 ? (row.disabled_at ?? nowS()) : nowS()) : null,
      priority,
      rank,
      limits.rpm,
      limits.tpm,
      limits.max_concurrent,
      limits.monthly_token_quota,
      limits.daily_job_quota,
      JSON.stringify([...new Set(models)]),
      role === 'owner' || scopes === null ? null : JSON.stringify([...new Set(scopes)]),
      id,
    );
    const user = this.get(id) as User;
    const after = user.access as UserAccess;
    const changes: UserChanges = {};
    const note = (field: keyof UserChanges, a: unknown, b: unknown): void => {
      if (JSON.stringify(a) !== JSON.stringify(b)) changes[field] = [a, b];
    };
    note('role', before.role, user.role);
    note('disabled', before.disabled, user.disabled);
    note('priority', access.priority, after.priority);
    note('rank', access.rank, after.rank);
    note('limits', access.limits, after.limits);
    note('models', access.models, after.models);
    note('scopes', access.scopes, after.scopes);
    return { user, changes };
  }

  count(): number {
    return this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM users')?.n ?? 0;
  }

  hasOwner(): boolean {
    return Boolean(this.db.get("SELECT 1 FROM users WHERE role = 'owner' AND disabled = 0 LIMIT 1"));
  }

  list(): User[] {
    return this.db.all<UserRow>('SELECT * FROM users ORDER BY created_at').map((row) => this.toUser(row));
  }

  get(id: string): User | null {
    const row = this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', id);
    return row ? this.toUser(row) : null;
  }

  getByUsername(username: string): User | null {
    const row = this.rowByName(username);
    return row ? this.toUser(row) : null;
  }

  /** The user whose verified recovery address this is (case-insensitive), or null. */
  getByEmail(email: string): User | null {
    const row = this.db.get<UserRow>('SELECT * FROM users WHERE email = ? COLLATE NOCASE AND email_verified_at IS NOT NULL', email.trim());
    return row ? this.toUser(row) : null;
  }

  private rowByName(username: string): UserRow | undefined {
    return this.db.get<UserRow>('SELECT * FROM users WHERE username = ?', username);
  }

  /** `mustChangePassword`: the password was chosen by someone else (CLI, an admin); the user picks their own first. */
  async create(username: string, password: string, role: Role, options: { mustChangePassword?: boolean } = {}): Promise<User> {
    if (this.rowByName(username)) throw new ApiError(409, 'conflict', `a user named ${username} already exists`);
    const id = `usr_${randomId(12)}`;
    this.db.run(
      'INSERT INTO users (id, username, password_hash, role, created_at, must_change_password) VALUES (?,?,?,?,?,?)',
      id,
      username,
      await hashPassword(password),
      role,
      nowS(),
      options.mustChangePassword ? 1 : 0,
    );
    return this.get(id) as User;
  }

  delete(id: string): void {
    const user = this.get(id);
    if (!user) throw new ApiError(404, 'not_found', 'no such user');
    if (user.role === 'owner' && !user.disabled && this.enabledOwners() <= 1) {
      throw new ApiError(409, 'conflict', 'the last owner cannot be removed');
    }
    this.db.run('DELETE FROM users WHERE id = ?', id);
  }

  /**
   * Check a username, password and (when enabled) the second factor: a TOTP code or a backup code. A TOTP step is
   * accepted once (replaying the same code inside its window fails); a backup code is used up.
   */
  async verifyCredentials(username: string, password: string, factor: SecondFactor = {}): Promise<CredentialResult> {
    const row = this.rowByName(username);
    this.dummyHash ??= hashPassword('moonpie-dummy-password');
    const passwordOk = await verifyPassword(password, row?.password_hash ?? (await this.dummyHash));
    if (!row || !passwordOk) return { ok: false, reason: 'bad_credentials' };
    if (row.disabled === 1) return { ok: false, reason: 'disabled' };
    let usedBackupCode = false;
    let usedPasskey = false;
    if (factor.passkey) {
      // A passkey stands in for the authenticator code (SEC-F04): it proves the same thing, and more.
      if (!(await factor.passkey(row.id))) return { ok: false, reason: 'passkey_invalid', userId: row.id };
      usedPasskey = true;
    } else if (row.totp_enabled === 1 && row.totp_secret) {
      const second = this.checkSecondFactor(row.id, factor);
      if (second === 'missing') return { ok: false, reason: 'totp_required', userId: row.id };
      if (second === 'invalid') return { ok: false, reason: 'totp_invalid' };
      usedBackupCode = second === 'backup_code';
    } else if (factor.passkeyEnrolled?.(row.id)) {
      return { ok: false, reason: 'passkey_required', userId: row.id };
    }
    this.db.run('UPDATE users SET last_login_at = ? WHERE id = ?', nowS(), row.id);
    return { ok: true, user: this.toUser({ ...row, last_login_at: nowS() }), usedBackupCode, usedPasskey };
  }

  /**
   * The second factor of a user with two-factor on: `totp` (a fresh code, used up) or `backup_code` (used up).
   * `missing` when neither was given, `invalid` when the one given is wrong. A user without two-factor: `not_needed`.
   */
  checkSecondFactor(userId: string, factor: SecondFactor): 'not_needed' | 'missing' | 'invalid' | 'totp' | 'backup_code' {
    const row = this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', userId);
    if (!row || row.totp_enabled !== 1 || !row.totp_secret) return 'not_needed';
    if (factor.totp) {
      const step = verifyTotp(this.secrets.open(row.totp_secret), factor.totp);
      if (step === null) return 'invalid';
      // One statement checks and records the step, so two requests racing with the same code cannot both pass.
      if (this.db.run('UPDATE users SET totp_last_step = ? WHERE id = ? AND totp_last_step < ?', step, row.id, step).changes !== 1) return 'invalid';
      return 'totp';
    }
    if (factor.backupCode) return this.useBackupCode(row.id, factor.backupCode) ? 'backup_code' : 'invalid';
    return 'missing';
  }

  async checkPassword(userId: string, password: string): Promise<boolean> {
    const row = this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', userId);
    return row ? verifyPassword(password, row.password_hash) : false;
  }

  /** Set a password. `mustChange`: it was chosen by someone else (admin reset, CLI); default false clears the flag. */
  async setPassword(userId: string, password: string, options: { mustChange?: boolean } = {}): Promise<void> {
    this.db.run(
      'UPDATE users SET password_hash = ?, must_change_password = ?, password_changed_at = ? WHERE id = ?',
      await hashPassword(password),
      options.mustChange ? 1 : 0,
      nowS(),
      userId,
    );
  }

  /** Create a pending TOTP secret. It takes effect only after `enableTotp` proves the user can generate codes. */
  beginTotp(userId: string): { secret: string; otpauth_url: string } {
    const user = this.get(userId);
    if (!user) throw new ApiError(404, 'not_found', 'no such user');
    if (user.totp_enabled) throw new ApiError(409, 'conflict', 'two-factor authentication is already on; turn it off first');
    const secret = generateTotpSecret();
    this.db.run('UPDATE users SET totp_secret = ?, totp_enabled = 0, totp_last_step = 0 WHERE id = ?', this.secrets.seal(secret), userId);
    return { secret, otpauth_url: otpauthUrl(secret, user.username) };
  }

  /** Turn two-factor on with a code from the app. Returns the new backup codes (shown once), or null for a wrong code. */
  enableTotp(userId: string, code: string): string[] | null {
    const row = this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', userId);
    if (!row?.totp_secret) throw new ApiError(409, 'conflict', 'start two-factor setup first');
    if (row.totp_enabled === 1) throw new ApiError(409, 'conflict', 'two-factor authentication is already on');
    const step = verifyTotp(this.secrets.open(row.totp_secret), code);
    if (step === null) return null;
    this.db.run('UPDATE users SET totp_enabled = 1, totp_last_step = ? WHERE id = ?', step, userId);
    return this.regenerateBackupCodes(userId);
  }

  disableTotp(userId: string): void {
    this.db.transaction(() => {
      this.db.run('UPDATE users SET totp_enabled = 0, totp_secret = NULL, totp_last_step = 0 WHERE id = ?', userId);
      this.db.run('DELETE FROM totp_backup_codes WHERE user_id = ?', userId);
    });
  }

  // ---- backup codes ----

  /** Replace every backup code of a user with `BACKUP_CODE_COUNT` new ones; returns them (the only time they exist in clear). */
  regenerateBackupCodes(userId: string): string[] {
    const codes = Array.from({ length: BACKUP_CODE_COUNT }, generateBackupCode);
    this.db.transaction(() => {
      this.db.run('DELETE FROM totp_backup_codes WHERE user_id = ?', userId);
      for (const code of codes) this.db.run('INSERT INTO totp_backup_codes (user_id, code_hash, created_at) VALUES (?,?,?)', userId, this.secrets.mac(normalizeBackupCode(code)), nowS());
    });
    return codes;
  }

  backupCodesLeft(userId: string): number {
    return this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM totp_backup_codes WHERE user_id = ? AND used_at IS NULL', userId)?.n ?? 0;
  }

  /** Use up one backup code. False when it is unknown or was used before. */
  useBackupCode(userId: string, code: string): boolean {
    const normalized = normalizeBackupCode(code);
    if (!/^[a-z0-9]{8,32}$/.test(normalized)) return false;
    return this.db.run('UPDATE totp_backup_codes SET used_at = ? WHERE user_id = ? AND code_hash = ? AND used_at IS NULL', nowS(), userId, this.secrets.mac(normalized)).changes === 1;
  }

  // ---- recovery email ----

  /** Make `email` the user's verified recovery address. Another account holding it already is a conflict. */
  setVerifiedEmail(userId: string, email: string): void {
    const holder = this.getByEmail(email);
    if (holder && holder.id !== userId) throw new ApiError(409, 'conflict', 'this address is already the recovery email of another account');
    this.db.run('UPDATE users SET email = ?, email_verified_at = ?, email_prompt_skipped = NULL WHERE id = ?', email.trim(), nowS(), userId);
  }

  removeEmail(userId: string): void {
    this.db.run('UPDATE users SET email = NULL, email_verified_at = NULL WHERE id = ?', userId);
  }

  /** The mail setup (fingerprint) the user postponed the recovery-email step for, or null. */
  emailPromptSkipped(userId: string): string | null {
    return this.db.get<{ email_prompt_skipped: string | null }>('SELECT email_prompt_skipped FROM users WHERE id = ?', userId)?.email_prompt_skipped ?? null;
  }

  skipEmailPrompt(userId: string, fingerprint: string): void {
    this.db.run('UPDATE users SET email_prompt_skipped = ? WHERE id = ?', fingerprint, userId);
  }

  /** Usernames of enabled owners without a verified recovery address. */
  ownersWithoutEmail(): string[] {
    return this.db.all<{ username: string }>("SELECT username FROM users WHERE role = 'owner' AND disabled = 0 AND (email IS NULL OR email_verified_at IS NULL) ORDER BY created_at").map((row) => row.username);
  }
}
