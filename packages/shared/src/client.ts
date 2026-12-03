import { HEADER_CSRF } from './auth.js';
import type {
  AdminPasswordReset, ApiKey, ApiKeyCreate, ApiKeyUpdate, ApiKeyWithSecret, BackupCodes, EmailCodeSent, EmailSet, EmailVerify, LoginRequest, PasswordChange,
  RecoverAccepted, RecoverComplete, SessionInfo, TotpDisable, TotpSetup, User, UserCreate, UserImpact, UserList, UserUpdate, WhoAmI,
} from './auth.js';
import type { ConfigPatch, LlmModel, LlmModelInput, SettingsResponse, SettingsSchemaResponse } from './config.js';
import type { ModelChecksum, ModelDownload, ModelDownloadList, ModelDownloadRequest } from './models.js';
import type { LlmStatus } from './queue.js';
import { ROUTES, path } from './routes.js';
import type {
  AuditEntry, BackupRequestOptions, MailStatus, MailTestResult, RestoreRequestOptions, RestoreResponse, ServiceStatus, SetupOwner, SetupStatus, SystemInfo, TunnelRoutes, TunnelStatus,
} from './system.js';
import type { Batch, BatchCreate, BatchResult, KeyUsage, UsageRange } from './usage.js';

export interface ClientOptions {
  /** Server origin, for example `https://moonpie.example.com`. Empty string = same origin (browser). */
  baseUrl: string;
  /** API key auth. */
  apiKey?: string;
  /** Session auth (browser): cookies are sent, and `csrf` (from login / me) is attached to state-changing calls. */
  session?: { csrf: string | null };
  fetch?: typeof fetch;
}

/** Thrown for every non-2xx response, whatever the dialect of the route. */
export class MoonPieApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfterS: number | null,
    readonly requestId: string | null,
  ) {
    super(message);
    this.name = 'MoonPieApiError';
  }
}

interface RequestOptions {
  method?: string;
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined>;
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

function parseError(status: number, payload: unknown): { code: string; message: string } {
  if (payload && typeof payload === 'object' && 'error' in payload) {
    const error = (payload as { error: unknown }).error;
    if (error && typeof error === 'object') {
      const e = error as { code?: unknown; type?: unknown; message?: unknown };
      const code = typeof e.code === 'string' ? e.code : typeof e.type === 'string' ? e.type : `http_${status}`;
      return { code, message: typeof e.message === 'string' ? e.message : `HTTP ${status}` };
    }
  }
  return { code: `http_${status}`, message: `HTTP ${status}` };
}

export type MoonPieClient = ReturnType<typeof createClient>;

export function createClient(options: ClientOptions) {
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  const base = options.baseUrl.replace(/\/+$/, '');
  const session = options.session;

  function buildUrl(route: string, query?: RequestOptions['query']): string {
    const search = new URLSearchParams();
    for (const [name, value] of Object.entries(query ?? {})) {
      if (value !== undefined) search.set(name, String(value));
    }
    const qs = search.toString();
    return `${base}${route}${qs ? `?${qs}` : ''}`;
  }

  /** Low-level call: returns the raw Response (use for streams and downloads). Throws MoonPieApiError on failure. */
  async function raw(route: string, opts: RequestOptions = {}): Promise<Response> {
    const method = opts.method ?? (opts.body === undefined ? 'GET' : 'POST');
    const headers: Record<string, string> = { accept: 'application/json', ...opts.headers };
    if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`;
    if (session?.csrf && method !== 'GET' && method !== 'HEAD') headers[HEADER_CSRF] = session.csrf;
    let body: BodyInit | undefined;
    if (opts.body instanceof Uint8Array || typeof opts.body === 'string') {
      body = opts.body as BodyInit;
    } else if (opts.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(opts.body);
    }
    const response = await doFetch(buildUrl(route, opts.query), {
      method,
      headers,
      body,
      signal: opts.signal,
      credentials: session ? 'include' : 'omit',
    });
    if (!response.ok) {
      const payload: unknown = await response.json().catch(() => null);
      const { code, message } = parseError(response.status, payload);
      const retry = Number(response.headers.get('retry-after'));
      throw new MoonPieApiError(
        response.status,
        code,
        message,
        Number.isFinite(retry) && retry > 0 ? retry : null,
        response.headers.get('x-moonpie-request-id'),
      );
    }
    return response;
  }

  async function json<T>(route: string, opts: RequestOptions = {}): Promise<T> {
    const response = await raw(route, opts);
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }

  return {
    raw,
    json,
    /** Update the CSRF token after login. */
    setCsrf(csrf: string | null): void {
      if (session) session.csrf = csrf;
    },

    auth: {
      async login(body: LoginRequest): Promise<SessionInfo> {
        const info = await json<SessionInfo>(ROUTES.authLogin, { body });
        if (session) session.csrf = info.csrf;
        return info;
      },
      logout: () => json<void>(ROUTES.authLogout, { method: 'POST' }),
      me: () => json<SessionInfo>(ROUTES.authMe),
      /** The credential in use (API key or session): scopes, limits, priority, model allow-list, policy caps. */
      whoami: () => json<WhoAmI>(ROUTES.authWhoami),
      changePassword: (body: PasswordChange) => json<void>(ROUTES.authPassword, { body }),
      /** Needs the current password. */
      totpSetup: (currentPassword: string) => json<TotpSetup>(ROUTES.authTotpSetup, { body: { current_password: currentPassword } }),
      totpEnable: (code: string) => json<BackupCodes>(ROUTES.authTotpEnable, { body: { code } }),
      totpDisable: (body: TotpDisable) => json<void>(ROUTES.authTotpDisable, { body }),
      regenerateBackupCodes: (password: string) => json<BackupCodes>(ROUTES.authBackupCodes, { body: { password } }),
      setEmail: (body: EmailSet) => json<EmailCodeSent>(ROUTES.authEmail, { body }),
      verifyEmail: (body: EmailVerify) => json<SessionInfo>(ROUTES.authEmailVerify, { body }),
      removeEmail: (password: string) => json<void>(ROUTES.authEmail, { method: 'DELETE', body: { password } }),
      skipEmail: () => json<SessionInfo>(ROUTES.authEmailSkip, { method: 'POST' }),
      recover: (login: string) => json<RecoverAccepted>(ROUTES.authRecover, { body: { login } }),
      recoverComplete: (body: RecoverComplete) => json<void>(ROUTES.authRecoverComplete, { body }),
      listUsers: () => json<UserList>(ROUTES.users),
      createUser: (body: UserCreate) => json<User>(ROUTES.users, { body }),
      /** Role, enabled, priority, rank, limits, models, scopes (docs/ACCOUNTS.md). */
      updateUser: (id: string, body: UserUpdate) => json<User>(path(ROUTES.user, { id }), { method: 'PATCH', body }),
      /** What deleting the account would take with it. */
      userImpact: (id: string) => json<UserImpact>(path(ROUTES.userImpact, { id })),
      /** `deleteKeys`: remove the account's keys too (they stop working either way). */
      deleteUser: (id: string, options: { deleteKeys?: boolean } = {}) => json<void>(path(ROUTES.user, { id }), { method: 'DELETE', ...(options.deleteKeys ? { body: { delete_keys: true } } : {}) }),
      resetUserPassword: (id: string, body: AdminPasswordReset) => json<void>(path(ROUTES.userPassword, { id }), { body }),
    },

    mail: {
      status: () => json<MailStatus>(ROUTES.mail),
      setPassword: (password: string) => json<MailStatus>(ROUTES.mailPassword, { method: 'PUT', body: { password } }),
      removePassword: () => json<MailStatus>(ROUTES.mailPassword, { method: 'DELETE' }),
      test: (to?: string) => json<MailTestResult>(ROUTES.mailTest, { body: to ? { to } : {} }),
    },

    keys: {
      list: () => json<{ keys: ApiKey[] }>(ROUTES.keys),
      get: (id: string) => json<ApiKey>(path(ROUTES.key, { id })),
      create: (body: ApiKeyCreate) => json<ApiKeyWithSecret>(ROUTES.keys, { body }),
      update: (id: string, body: ApiKeyUpdate) => json<ApiKey>(path(ROUTES.key, { id }), { method: 'PATCH', body }),
      remove: (id: string) => json<void>(path(ROUTES.key, { id }), { method: 'DELETE' }),
      rotate: (id: string) => json<ApiKeyWithSecret>(path(ROUTES.keyRotate, { id }), { method: 'POST' }),
      usage: (id: string, range: UsageRange = '24h') => json<KeyUsage>(path(ROUTES.keyUsage, { id }), { query: { range } }),
    },

    settings: {
      get: () => json<SettingsResponse>(ROUTES.settings),
      /** `revision`: the one `get` answered; a config changed since makes the server answer 409 instead of saving. */
      patch: (body: ConfigPatch, options: { revision?: string } = {}) =>
        json<SettingsResponse>(ROUTES.settings, { method: 'PATCH', body, ...(options.revision ? { headers: { 'if-match': `"${options.revision}"` } } : {}) }),
      schema: () => json<SettingsSchemaResponse>(ROUTES.settingsSchema),
    },

    models: {
      registry: () => json<{ models: LlmModel[]; default_llm: string | null }>(ROUTES.modelRegistry),
      upsert: (model: LlmModelInput) => json<LlmModel>(path(ROUTES.modelRegistryEntry, { id: model.id }), { method: 'PUT', body: model }),
      remove: (id: string) => json<void>(path(ROUTES.modelRegistryEntry, { id }), { method: 'DELETE' }),
      verify: (id: string) =>
        json<{ ok: boolean; checks: { name: string; ok: boolean; detail: string }[] }>(path(ROUTES.modelVerify, { id }), { method: 'POST' }),
      list: () => json<{ object: 'list'; data: { id: string; object: 'model'; owned_by: string }[] }>(ROUTES.models),
      /** sha256 of a registered model's GGUF; pass the expected value to get `matches`. */
      checksum: (id: string, sha256?: string) => json<ModelChecksum>(path(ROUTES.modelChecksum, { id }), { method: 'POST', body: sha256 ? { sha256 } : {} }),
      download: (request: ModelDownloadRequest) => json<ModelDownload>(ROUTES.modelDownloads, { body: request }),
      downloads: () => json<ModelDownloadList>(ROUTES.modelDownloads),
      /** Run an interrupted, failed or cancelled download again under the same id; its partial file is continued. */
      resumeDownload: (id: string) => json<ModelDownload>(path(ROUTES.modelDownloadResume, { id }), { method: 'POST' }),
      downloadStatus: (id: string) => json<ModelDownload>(path(ROUTES.modelDownload, { id })),
      /** Cancel a queued or running download (`keepPart` keeps the partial file for a later resume), or forget a finished one. */
      cancelDownload: (id: string, keepPart = false) => json<ModelDownload>(path(ROUTES.modelDownload, { id }), { method: 'DELETE', query: { keep_part: keepPart ? 1 : undefined } }),
    },

    llm: {
      status: () => json<LlmStatus>(ROUTES.llmStatus),
      start: (id: string, gpu?: number | null) => json<LlmStatus>(path(ROUTES.llmReplicaStart, { id }), { body: { gpu: gpu ?? null } }),
      stop: (replicaId: string) => json<LlmStatus>(path(ROUTES.llmReplicaStop, { id: replicaId }), { method: 'POST' }),
    },

    batches: {
      create: (body: BatchCreate) => json<Batch>(ROUTES.batches, { body }),
      list: () => json<{ object: 'list'; data: Batch[] }>(ROUTES.batches),
      get: (id: string) => json<Batch>(path(ROUTES.batch, { id })),
      results: (id: string) => json<{ object: 'list'; data: BatchResult[] }>(path(ROUTES.batchResults, { id })),
      cancel: (id: string) => json<Batch>(path(ROUTES.batchCancel, { id }), { method: 'POST' }),
    },

    system: {
      info: () => json<SystemInfo>(ROUTES.system),
      audit: (query: { limit?: number; before?: number; action?: string } = {}) =>
        json<{ entries: AuditEntry[]; next_before: number | null }>(ROUTES.audit, { query }),
      services: () => json<{ services: ServiceStatus[] }>(ROUTES.services),
      restartService: (id: string) => json<ServiceStatus>(path(ROUTES.serviceRestart, { id }), { method: 'POST' }),
      /** Returns the backup archive (gzip tar) as a Response to stream to disk. */
      backup: (options: BackupRequestOptions = {}) =>
        raw(ROUTES.systemBackup, {
          method: 'POST',
          query: { include_secrets: options.include_secrets ? 1 : undefined, include_metrics: options.include_metrics ? 1 : undefined, include_projects: options.include_projects ? 1 : undefined, include_voices: options.include_voices ? 1 : undefined, include_favourites: options.include_favourites ? 1 : undefined },
        }),
      /**
       * Stages the archive; it is applied at the next start. By default only the database (and the master key, when
       * the archive has it) is replaced: `config: 'replace'`, `projects` and `metrics` are explicit.
       */
      restore: (archive: Uint8Array, options: RestoreRequestOptions = {}) =>
        json<RestoreResponse>(ROUTES.systemRestore, {
          method: 'POST',
          body: archive,
          headers: { 'content-type': 'application/gzip' },
          query: { config: options.config, projects: options.projects ? 1 : undefined, metrics: options.metrics ? 1 : undefined, voices: options.voices ? 1 : undefined, favourites: options.favourites ? 1 : undefined },
        }),
      restorePending: () =>
        json<{ pending: { staged_at: number; restored: string[] } | null; last_applied: { applied_at: number; applied: string[]; skipped: string[] } | null }>(ROUTES.systemRestore),
      cancelRestore: () => json<{ cancelled: boolean }>(ROUTES.systemRestore, { method: 'DELETE' }),
    },

    tunnel: {
      status: () => json<TunnelStatus>(ROUTES.tunnel),
      start: () => json<TunnelStatus>(ROUTES.tunnelStart, { method: 'POST' }),
      stop: () => json<TunnelStatus>(ROUTES.tunnelStop, { method: 'POST' }),
      routes: () => json<TunnelRoutes>(ROUTES.tunnelRoutes),
    },

    setup: {
      status: (token?: string) =>
        json<SetupStatus>(ROUTES.setupStatus, { headers: token ? { 'x-moonpie-setup-token': token } : {} }),
      createOwner: (body: SetupOwner, token?: string) =>
        json<SessionInfo>(ROUTES.setupOwner, { body, headers: token ? { 'x-moonpie-setup-token': token } : {} }),
      complete: (token?: string) =>
        json<SetupStatus>(ROUTES.setupComplete, { method: 'POST', headers: token ? { 'x-moonpie-setup-token': token } : {} }),
    },
  };
}
