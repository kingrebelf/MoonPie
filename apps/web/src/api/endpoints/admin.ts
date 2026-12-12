/** Auth, first-run setup, keys, settings, the model registry, LLM replicas, system, services, tunnel and the audit log. */
import type {
  RestartAccepted, RestartPreview, RestartRequest,
  AdminPasswordReset, EmailSet, EmailVerify, MailStatus, RecoverComplete, TotpDisable,
  ApiKey, ApiKeyCreate, AuthSessionList, Passkey, PasskeyChallenge, PasskeyList, ApiKeyUpdate, ApiKeyWithSecret, AuditEntry, BackupRequestOptions, ConfigPatch, DownloadsResponse, KeyUsage, LlmModel, LlmModelInput,
  LlmStatus, LoginRequest, ModelChecksum, ModelDownload, ModelDownloadList, ModelDownloadRequest, PasswordChange, RestoreRequestOptions, RestoreResponse, ServiceStatus,
  NetworkReport, SessionInfo, SettingsResponse, SettingsSchemaResponse, SetupOwner, SetupStatus, SystemInfo, TotpSetup, TunnelRoutes, TunnelStatus, UpdateCheck, UpdateRequest, UsageRange, User,
  UserCreate, UserImpact, UserList, UserPreferences, UserUpdate, WhoAmI,
} from '@moonpie/shared';
import { HEADER_SETUP_TOKEN } from '@moonpie/shared';
import { ApiError, request, requestRaw, setCsrfToken } from '../http';
import { ROUTES, del, get, path, post, put, shared, sig, sseStream } from './core';
import type { CallOptions } from './core';

const withToken = (o: CallOptions | undefined, token: string | undefined) => ({ ...sig(o), ...(token ? { headers: { [HEADER_SETUP_TOKEN]: token } } : {}) });

export const auth = {
  /** Current session, or null when not signed in. Also learns the CSRF token. */
  async me(o?: CallOptions): Promise<SessionInfo | null> {
    try {
      const s = await get<SessionInfo>(ROUTES.authMe, o);
      setCsrfToken(s.csrf);
      return s;
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        setCsrfToken(null);
        return null;
      }
      throw e;
    }
  },
  /**
   * Sign in. A user with TOTP who sent no code gets 401 with `param: "totp"` (`ApiError.param`); the password was
   * right, so the form should ask for the code and send both again.
   */
  async login(body: LoginRequest): Promise<SessionInfo> {
    const s = await shared.auth.login(body);
    setCsrfToken(s.csrf);
    return s;
  },
  /**
   * What the presented credential is and may do: scopes, limits, the model allow-list and the server's policy caps.
   * Works for a session and for an API key (the focused studio page signs in with one), so nothing has to probe routes.
   */
  whoami: (o?: CallOptions) => get<WhoAmI>(ROUTES.authWhoami, o),
  /** Sign-in sessions (SEC-F03): the user's own, or (owners, `all`) everyone's; end one, or every other one. */
  sessions: {
    list: (all = false, o?: CallOptions) => get<AuthSessionList>(ROUTES.authSessions, o, all ? { all: '1' } : undefined),
    revoke: (id: string) => del<void>(path(ROUTES.authSession, { id })),
    revokeOthers: () => del<{ ended: number }>(ROUTES.authSessions),
  },
  /** Passkeys (SEC-F04). Registering and removing need the password (and a TOTP code when two-factor is on). */
  passkeys: {
    list: (o?: CallOptions) => get<PasskeyList>(ROUTES.authPasskeys, o),
    registerOptions: (body: { current_password: string; totp?: string }) => post<PasskeyChallenge>(ROUTES.authPasskeyRegisterOptions, body),
    register: (body: { challenge_id: string; name: string; response: unknown }) => post<Passkey>(ROUTES.authPasskeyRegister, body),
    remove: (id: string, body: { current_password: string; totp?: string }) => request<void>('DELETE', path(ROUTES.authPasskey, { id }), { body }),
    loginOptions: () => post<PasskeyChallenge>(ROUTES.authPasskeyLoginOptions, {}),
    /** Passwordless sign-in (`settings.auth.passkeys: passwordless`). */
    async login(body: { challenge_id: string; response: unknown }): Promise<SessionInfo> {
      const s = await post<SessionInfo>(ROUTES.authPasskeyLogin, body);
      setCsrfToken(s.csrf);
      return s;
    },
  },
  async logout(): Promise<void> {
    await shared.auth.logout();
    setCsrfToken(null);
  },
  /** Every other session of the user is signed out by the server. */
  changePassword: (body: PasswordChange) => shared.auth.changePassword(body),
  /**
   * Start TOTP enrolment with the current password: a new secret and its `otpauth://` URL. Nothing is on until
   * `totpEnable` accepts a code.
   */
  totpSetup: (currentPassword: string) => shared.auth.totpSetup(currentPassword),
  /** Turns two-factor on once the code checks out; the answer holds the backup codes (shown this once). */
  totpEnable: (code: string) => shared.auth.totpEnable(code),
  /** Needs the password and a current authenticator code (`totp`) or a backup code. */
  totpDisable: (body: TotpDisable) => shared.auth.totpDisable(body),
  /** New single-use backup codes; every old one stops working. Needs the current password. */
  regenerateBackupCodes: (password: string) => shared.auth.regenerateBackupCodes(password),
  /** The recovery email: send a code to a new address, confirm it (code or link token), remove it, or postpone the step. */
  email: {
    /** Needs the current password, and a current authenticator code when two-factor is on. */
    set: (body: EmailSet) => shared.auth.setEmail(body),
    verify: (body: EmailVerify) => shared.auth.verifyEmail(body),
    remove: (password: string) => shared.auth.removeEmail(password),
    skip: () => shared.auth.skipEmail(),
  },
  /** Account recovery while signed out: ask for a code (always 202), then set a new password with it. */
  recover: {
    request: (login: string) => shared.auth.recover(login),
    complete: (body: RecoverComplete) => shared.auth.recoverComplete(body),
  },
  /** The user's own preferences (an opaque object that follows them across browsers; the theme lives under `theme`). */
  preferences: {
    get: async (o?: CallOptions): Promise<Record<string, unknown>> => (await get<UserPreferences>(ROUTES.authPreferences, o)).preferences,
    /** Replaces the whole object: read, merge, then set. */
    set: async (preferences: Record<string, unknown>): Promise<Record<string, unknown>> => (await put<UserPreferences>(ROUTES.authPreferences, { preferences })).preferences,
  },
  users: {
    list: async (o?: CallOptions): Promise<User[]> => (await get<{ users: User[] }>(ROUTES.users, o)).users,
    /** Every account with what each used this month and day (`usage` by user id). */
    listWithUsage: (o?: CallOptions): Promise<UserList> => get<UserList>(ROUTES.users, o),
    create: (body: UserCreate) => shared.auth.createUser(body),
    update: (id: string, body: UserUpdate) => shared.auth.updateUser(id, body),
    impact: (id: string, o?: CallOptions): Promise<UserImpact> => get<UserImpact>(path(ROUTES.userImpact, { id }), o),
    remove: (id: string, options: { deleteKeys?: boolean } = {}) => shared.auth.deleteUser(id, options),
    /** An admin sets a new password for someone else; by default they must change it at their next sign-in. */
    resetPassword: (id: string, body: AdminPasswordReset) => shared.auth.resetUserPassword(id, body),
  },
};

/** Outgoing mail (owner): status, the write-only SMTP password and a test message. The rest is `settings.mail`. */
export const mail = {
  status: (o?: CallOptions) => get<MailStatus>(ROUTES.mail, o),
  setPassword: (password: string) => shared.mail.setPassword(password),
  removePassword: () => shared.mail.removePassword(),
  test: (to?: string) => shared.mail.test(to),
};
export type TotpEnrolment = TotpSetup;

export const setup = {
  /** `allowed` is true on the machine itself, or when `token` is the one-time setup token. */
  status: (token?: string, o?: CallOptions) => requestRaw('GET', ROUTES.setupStatus, withToken(o, token)).then((r) => r.json() as Promise<SetupStatus>),
  /** Creates the owner and signs them in. */
  async createOwner(body: SetupOwner, token?: string): Promise<SessionInfo> {
    const s = await shared.setup.createOwner(body, token);
    setCsrfToken(s.csrf);
    return s;
  },
  complete: (token?: string) => shared.setup.complete(token),
};

export const keys = {
  list: async (o?: CallOptions): Promise<ApiKey[]> => (await get<{ keys: ApiKey[] }>(ROUTES.keys, o)).keys,
  get: (id: string, o?: CallOptions) => get<ApiKey>(path(ROUTES.key, { id }), o),
  /** The answer carries the full key; it is never shown again. */
  create: (body: ApiKeyCreate): Promise<ApiKeyWithSecret> => shared.keys.create(body),
  update: (id: string, body: ApiKeyUpdate): Promise<ApiKey> => shared.keys.update(id, body),
  setEnabled: (id: string, enabled: boolean): Promise<ApiKey> => shared.keys.update(id, { enabled }),
  remove: (id: string): Promise<void> => shared.keys.remove(id),
  rotate: (id: string): Promise<ApiKeyWithSecret> => shared.keys.rotate(id),
  usage: (id: string, range: UsageRange = '24h', o?: CallOptions) => get<KeyUsage>(path(ROUTES.keyUsage, { id }), o, { range }),
};

export const settings = {
  get: (o?: CallOptions) => get<SettingsResponse>(ROUTES.settings, o),
  /**
   * JSON Merge Patch of the config: objects merge, arrays replace, `null` removes a key. The answer names sections
   * that need a restart. With `revision` (from `get`), a config changed since is refused with 409 instead of saved.
   */
  patch: (body: ConfigPatch | Record<string, unknown>, options: { revision?: string } = {}): Promise<SettingsResponse> => shared.settings.patch(body as ConfigPatch, options),
  /** JSON Schema of the whole config with defaults and descriptions: what the settings forms are drawn from. */
  schema: (o?: CallOptions) => get<SettingsSchemaResponse>(ROUTES.settingsSchema, o),
};

export interface ModelCheck {
  ok: boolean;
  checks: { name: string; ok: boolean; detail: string }[];
}

/** The LLM model registry (`config.models.llm`). Generator models are pool models: see `api.pool`. */
export const registry = {
  list: (o?: CallOptions) => get<{ models: LlmModel[]; default_llm: string | null }>(ROUTES.modelRegistry, o),
  upsert: (model: LlmModelInput): Promise<LlmModel> => shared.models.upsert(model),
  remove: (id: string): Promise<void> => shared.models.remove(id),
  verify: (id: string): Promise<ModelCheck> => shared.models.verify(id),
  /** sha256 of a registered managed model's GGUF, hashed on the server; `matches` when an expected value was sent. */
  checksum: (id: string, sha256?: string) => post<ModelChecksum>(path(ROUTES.modelChecksum, { id }), sha256 ? { sha256 } : {}),
};

export type ModelDownloadEvent = { event: 'progress' | 'done'; data: ModelDownload };

/** Server-side downloads of GGUF files into `models/llm/` (`/api/models/downloads*`). Owner only. */
export const modelDownloads = {
  list: (o?: CallOptions) => get<ModelDownloadList>(ROUTES.modelDownloads, o),
  get: (id: string, o?: CallOptions) => get<ModelDownload>(path(ROUTES.modelDownload, { id }), o),
  /** 202 with the queued download. `register` adds a managed model for the file once it is complete. */
  start: (body: ModelDownloadRequest) => post<ModelDownload>(ROUTES.modelDownloads, body),
  /** SSE: `progress` at most four times a second, then `done` with the final state. */
  async *events(id: string, o?: CallOptions): AsyncGenerator<ModelDownloadEvent, void, void> {
    for await (const msg of sseStream<ModelDownload>(path(ROUTES.modelDownloadEvents, { id }), o)) {
      if (msg.event === 'progress' || msg.event === 'done') yield { event: msg.event, data: msg.data };
    }
  },
  /** Cancel a queued or running download (`keepPart` keeps the partial file for a later resume), or forget a finished one. */
  cancel: (id: string, keepPart = false) => del<ModelDownload>(path(ROUTES.modelDownload, { id }), undefined, { keep_part: keepPart ? 1 : undefined }),
  /** Run an interrupted, failed or cancelled download again under the same id; its partial file is continued. */
  resume: (id: string) => post<ModelDownload>(path(ROUTES.modelDownloadResume, { id }), {}),
};

export const llm = {
  status: (o?: CallOptions) => get<LlmStatus>(ROUTES.llmStatus, o),
  start: (id: string, gpu?: number | null): Promise<LlmStatus> => shared.llm.start(id, gpu),
  stop: (replicaId: string): Promise<LlmStatus> => shared.llm.stop(replicaId),
};

export const tunnel = {
  status: (o?: CallOptions) => get<TunnelStatus>(ROUTES.tunnel, o),
  start: (): Promise<TunnelStatus> => shared.tunnel.start(),
  stop: (): Promise<TunnelStatus> => shared.tunnel.stop(),
  routes: (o?: CallOptions) => get<TunnelRoutes>(ROUTES.tunnelRoutes, o),
};

export const services = {
  list: async (o?: CallOptions): Promise<ServiceStatus[]> => (await get<{ services: ServiceStatus[] }>(ROUTES.services, o)).services,
  restart: (id: string): Promise<ServiceStatus> => shared.system.restartService(id),
};

export interface AuditQuery {
  limit?: number;
  /** Id of the oldest entry already shown (`next_before` of the previous page). */
  before?: number;
  /** Action prefix, for example `auth.` or `key.`. */
  action?: string;
  actor?: string;
  /** Words to find in the action, target, who, address or detail (all must match). */
  q?: string;
  /** Unix seconds, inclusive. */
  since?: number;
  /** Unix seconds, exclusive. */
  until?: number;
  /** Only done (`1`) or failed/refused (`0`) entries. */
  ok?: 0 | 1;
}
export interface AuditPage {
  entries: AuditEntry[];
  next_before: number | null;
}

export const audit = {
  list: (q?: AuditQuery, o?: CallOptions) => get<AuditPage>(ROUTES.audit, o, { ...q }),
  /** Every entry matching the filters (not only the loaded pages) as CSV, built on the server. */
  async exportCsv(q: Omit<AuditQuery, 'limit' | 'before'> = {}, o?: CallOptions): Promise<{ blob: Blob; filename: string }> {
    const res = await requestRaw('GET', ROUTES.auditExport, { ...sig(o), query: { ...q }, headers: { Accept: 'text/csv' } });
    const filename = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') ?? '')?.[1] ?? 'moonpie-audit.csv';
    return { blob: await res.blob(), filename };
  },
};

/** `GET /api/system/restore`. */
export interface RestoreStatus {
  pending: { staged_at: number; restored: string[] } | null;
  last_applied: { applied_at: number; applied: string[]; skipped: string[] } | null;
}

export const system = {
  info: (o?: CallOptions) => get<SystemInfo>(ROUTES.system, o),
  /** What a restart would interrupt, and whether this server can restart itself now (owner session only). */
  restartPreview: (o?: CallOptions) => get<RestartPreview>(ROUTES.systemRestart, o),
  /** Restart the whole server (owner session, password; `settings.server.allow_ui_restart`). 202, then it drains and exits. */
  restart: (body: RestartRequest) => post<RestartAccepted>(ROUTES.systemRestart, body),
  /** What the last update check found (never calls out). With `settings.updates.enabled` off: only the running version. */
  updateCheck: (o?: CallOptions) => get<UpdateCheck>(ROUTES.systemUpdateCheck, o),
  /** Ask the followed repository (GitHub or a fork) for new commits now (`settings.updates.enabled`). */
  updateCheckNow: () => post<UpdateCheck>(ROUTES.systemUpdateCheck, {}),
  /** Back up, pull, install, build and restart (owner session, password). 202 with the status; poll `updateCheck`. */
  update: (body: UpdateRequest) => post<UpdateCheck>(ROUTES.systemUpdate, body),
  /**
   * `POST /api/system/backup` streams a gzip tar. The answer is handed over as it arrives: `onProgress` is called
   * with the bytes received so far (the size is not known ahead: the archive is built while it is sent).
   */
  async backup(options: BackupRequestOptions = {}, onProgress?: (bytes: number) => void, o?: CallOptions): Promise<{ blob: Blob; filename: string }> {
    const res = await requestRaw('POST', ROUTES.systemBackup, {
      ...sig(o),
      query: {
        include_secrets: options.include_secrets ? 1 : undefined, include_metrics: options.include_metrics ? 1 : undefined, include_projects: options.include_projects ? 1 : undefined,
        include_voices: options.include_voices ? 1 : undefined, include_favourites: options.include_favourites ? 1 : undefined,
      },
      headers: { Accept: 'application/gzip' },
    });
    const name = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') ?? '')?.[1] ?? 'moonpie-backup.tar.gz';
    if (!res.body) return { blob: await res.blob(), filename: name };
    const reader = res.body.getReader();
    const parts: BlobPart[] = [];
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value as unknown as BlobPart);
      bytes += value.byteLength;
      onProgress?.(bytes);
    }
    return { blob: new Blob(parts, { type: 'application/gzip' }), filename: name };
  },
  /**
   * Stage a backup archive; it is applied at the next start. By default only the database (and the master key, when
   * the archive has it) is replaced: `config: 'replace'`, `projects` and `metrics` are explicit.
   */
  restore: (archive: Uint8Array | Blob, options: RestoreRequestOptions = {}) =>
    post<RestoreResponse>(ROUTES.systemRestore, archive, undefined, {
      headers: { 'Content-Type': 'application/gzip' },
      query: { config: options.config, projects: options.projects ? 1 : undefined, metrics: options.metrics ? 1 : undefined, voices: options.voices ? 1 : undefined, favourites: options.favourites ? 1 : undefined },
    }),
  /** A restore that waits for the next start (`pending`), and what the last applied one replaced and left alone. */
  restoreStatus: (o?: CallOptions) => get<RestoreStatus>(ROUTES.systemRestore, o),
  /** Drop a staged restore before it is applied. */
  cancelRestore: () => del<{ cancelled: boolean }>(ROUTES.systemRestore),
  /** Desktop app artifacts this server publishes (`web.downloads_dir`). Empty when nothing is published. */
  downloads: (o?: CallOptions) => get<DownloadsResponse>(ROUTES.systemDownloads, o),
  /** Reachability checks for Settings → Network: DNS, TLS, the tunnel and /health through every public address. Slow. */
  network: (o?: CallOptions) => get<NetworkReport>(ROUTES.systemNetwork, o),
  /** The sanitised "AI setup brief" of this install (owner session only); `full` appends docs/AI-SETUP-BRIEF.md. */
  setupBrief: (full = false, o?: CallOptions) => get<import('@moonpie/shared').SetupBriefResponse>(ROUTES.systemSetupBrief, o, full ? { full: 1 } : undefined),
};

