import type { Logger } from 'pino';
import type { ZodType } from 'zod';
import type { AccountLimits } from './auth/account.js';
import type { AuditLog } from './auth/audit.js';
import type { EmailCodes } from './auth/email-codes.js';
import type { Principal } from './auth/principal.js';
import type { Accounts } from './auth/accounts.js';
import type { KeyStore } from './auth/keys.js';
import type { PasskeyService } from './auth/passkeys.js';
import type { SessionStore } from './auth/sessions.js';
import type { LoginThrottle } from './auth/throttle.js';
import type { UserStore } from './auth/users.js';
import type { Paths } from './config/paths.js';
import type { Secrets } from './config/secrets.js';
import type { ConfigStore, ExtensionSection } from './config/store.js';
import type { Database } from './db/database.js';
import type { RouteRegistry } from './http/registry.js';
import type { BatchRunner } from './llm/batches.js';
import type { LlmGateway } from './llm/gateway.js';
import type { Mailer } from './mail/mailer.js';
import type { ModelRegistry } from './llm/models.js';
import type { ReplicaManager } from './llm/replicas.js';
import type { QueueManager } from './queue/manager.js';
import type { RateLimits } from './ratelimit/limits.js';
import type { StreamLimiter } from './ratelimit/streams.js';
import type { Supervisor } from './supervisor/supervisor.js';
import type { TunnelService } from './supervisor/tunnel.js';
import type { ProxyTrust } from './http/client-ip.js';
import type { UsageRecorder } from './usage/recorder.js';
import type { IncognitoHub } from './incognito.js';

/**
 * Everything a module needs, built once by `createApp`. Extensions (pool, generators, monitor, agents) receive this
 * object in `ServerExtension.register` and add their routes to `routes`.
 */
export interface AppContext {
  version: string;
  startedAt: number;
  paths: Paths;
  log: Logger;
  config: ConfigStore;
  secrets: Secrets;
  db: Database;
  audit: AuditLog;
  users: UserStore;
  sessions: SessionStore;
  /** Passkeys (WebAuthn, SEC-F04): `settings.auth.passkeys`. */
  passkeys: PasskeyService;
  keys: KeyStore;
  /** User accounts: who stands behind a key, a key as its account allows it, per-account priority and limits. */
  accounts: Accounts;
  loginThrottle: LoginThrottle;
  /** Outgoing mail (`settings.mail`, password sealed in `secrets/smtp-password`). */
  mailer: Mailer;
  /** One-time codes sent by email (recovery address verification, account recovery). */
  emailCodes: EmailCodes;
  /** Rate limits of the email and recovery routes. */
  accountLimits: AccountLimits;
  limits: RateLimits;
  /** Open event streams and WebSockets per credential and per address. Routes set `stream: true`; upgrades call `acquire`. */
  streams: StreamLimiter;
  routes: RouteRegistry;
  supervisor: Supervisor;
  models: ModelRegistry;
  replicas: ReplicaManager;
  queue: QueueManager;
  usage: UsageRecorder;
  /** In-process LLM calls for server-side features (agents): queued and accounted like any HTTP request. */
  llm: LlmGateway;
  batches: BatchRunner;
  tunnel: TunnelService;
  /** Whose forwarding headers name the client (`settings.network.trusted_proxies`; http/client-ip.ts). */
  proxyTrust: ProxyTrust;
  /** First-run state and the one-time setup token (`secrets/setup-token`, 0600; gone once setup is complete). */
  setup: SetupState;
  /**
   * Policy caps by feature area, reported by `GET /api/auth/whoami` under `policy.<area>`. An extension that limits
   * a credential beyond its scopes (the agents' permission-mode cap) adds its function here in `register`.
   */
  credentialPolicies: Map<string, (principal: Principal) => Record<string, unknown>>;
  /**
   * Work an account leaves behind, by feature area (docs/ACCOUNTS.md): `count` says how much of it is unfinished (the
   * Users page shows it before a delete), `cancel` stops it when the account is deleted and returns how much it
   * stopped. `keyIds` are the account's keys (and the keys those made). The generators register `jobs`.
   */
  accountWork: Map<string, { count(userId: string, keyIds: readonly string[]): number; cancel(userId: string, keyIds: readonly string[]): number }>;
  /** Incognito state holders (generator jobs, agent sessions) and the switch (`settings.incognito`). */
  incognito: IncognitoHub;
  /**
   * The LLM model library (`/api/models/*`, models/library.ts), set by `createApp` before extensions register: the
   * training studio adds exported models through it.
   */
  modelLibrary?: import('./models/library.js').ModelLibrary;
  /** Test hooks of the Dataset Library's Hub client (a local fake hub); never set from config or requests. */
  datasetHubHooks?: import('./generators/training/library/hub.js').DatasetHubHooks;
  /**
   * Run one request through the router of a profile, as if it had arrived on the listener of `from` with the same
   * client address (the MCP server's tools, docs/MCP.md): every route, scope, rate-limit and body check applies.
   * Set by the HTTP front; absent in apps built without one.
   */
  dispatch?: (request: import('./http/server.js').InternalRequest) => Promise<import('./http/server.js').InternalResponse>;
  /** Addresses the listeners are bound to, filled in by `App.start`. */
  listeners: { name: string; host: string; port: number; profile: string }[];
  /**
   * Drain, stop and exit with `code` (UI-F02, `POST /api/system/restart`). Set only by `moonpie-server start`; an app
   * made any other way (tests, embedding) cannot restart itself.
   */
  requestRestart?: (code: number) => void;
  /** Who would start the server again after it exits; replaced by tests with a fake probe. */
  restartControl?: import('./admin/restart.js').RestartControl;
  /** Built-in updates from GitHub or a fork (`settings.updates`); replaced by tests with a fake command runner. */
  updater?: import('./admin/updater.js').Updater;
}

export interface SetupState {
  isComplete(): boolean;
  /** Constant-time check of a presented setup token. */
  tokenMatches(token: string | undefined): boolean;
  complete(): void;
}

/**
 * A feature area owned by another team. `register` runs before the listeners are built (add routes here);
 * `start` after they are listening; `stop` during shutdown, before children are stopped.
 */
export interface ServerExtension {
  name: string;
  /**
   * The zod schema of the config section this extension owns. `createApp` hands it to `ConfigStore.registerSection`,
   * which validates changes to the section and adds it to `GET /api/settings/schema`.
   */
  configSchema?: { section: ExtensionSection; schema: ZodType };
  register(ctx: AppContext): void | Promise<void>;
  start?(ctx: AppContext): void | Promise<void>;
  stop?(ctx: AppContext): void | Promise<void>;
}
