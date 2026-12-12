import { readFileSync } from 'node:fs';
import { IncognitoHub, incognitoRoutes } from './incognito.js';
import type { Logger } from 'pino';
import type { DemandSignal } from '@moonpie/shared';
import { authRoutes } from './admin/auth-routes.js';
import { downloadRoutes } from './admin/downloads.js';
import { networkRoutes } from './admin/network-routes.js';
import { setupBriefRoutes } from './admin/setup-brief-routes.js';
import { applyStagedRestore, type AppliedRestore } from './admin/backup.js';
import { keyRoutes } from './admin/key-routes.js';
import { logRoutes } from './admin/log-routes.js';
import { systemRoutes } from './admin/system-routes.js';
import { ModelDownloads, type ModelDownloadHooks } from './admin/model-download.js';
import { modelDownloadRoutes } from './admin/model-download-routes.js';
import { ModelLibrary, type LibraryHooks } from './models/library.js';
import { modelLibraryRoutes } from './models/routes.js';
import { whoamiRoutes } from './admin/whoami-routes.js';
import { AccountLimits } from './auth/account.js';
import { AuditLog } from './auth/audit.js';
import { EmailCodes } from './auth/email-codes.js';
import { Accounts } from './auth/accounts.js';
import { KeyStore } from './auth/keys.js';
import { PasskeyService } from './auth/passkeys.js';
import { SessionStore } from './auth/sessions.js';
import { knownAddressesIn, LoginThrottle } from './auth/throttle.js';
import { UserStore } from './auth/users.js';
import { ensureLayout, pathsFor, resolveHome, type Paths } from './config/paths.js';
import { Secrets } from './config/secrets.js';
import { ConfigStore } from './config/store.js';
import type { AppContext, ServerExtension, SetupState } from './context.js';
import { Database } from './db/database.js';
import { openapiRoutes } from './http/openapi.js';
import { mcpRoutes } from './mcp/index.js';
import { RouteRegistry } from './http/registry.js';
import { HttpServer } from './http/server.js';
import { BatchRunner } from './llm/batches.js';
import { LlmGateway } from './llm/gateway.js';
import { loopWatchdog, startSystemdWatchdog } from './util/loop-watchdog.js';
import { ModelRegistry } from './llm/models.js';
import { DefaultSchedulerPolicy, type SchedulerPolicy } from './llm/policy.js';
import { ReplicaManager } from './llm/replicas.js';
import { llmRoutes } from './llm/routes.js';
import { decisionsRoutes } from './decisions/routes.js';
import { chatHistoryRoutes } from './chat/history.js';
import { WebTools, type SearchProvider } from './llm/web-tools.js';
import { createLogger, type LogOptions } from './logging.js';
import { mailRoutes } from './admin/mail-routes.js';
import { Mailer } from './mail/mailer.js';
import type { SmtpOptions } from './mail/smtp.js';
import { QueueManager } from './queue/manager.js';
import { RateLimits } from './ratelimit/limits.js';
import { StreamLimiter } from './ratelimit/streams.js';
import { Supervisor } from './supervisor/supervisor.js';
import { TunnelService } from './supervisor/tunnel.js';
import { ConfiguredProxyTrust } from './http/client-ip.js';
import { UsageRecorder } from './usage/recorder.js';
import { constantTimeEqual, randomToken } from './util/crypto.js';
import { nowS } from './util/misc.js';
import type { GuardedFetchOptions } from './util/ssrf.js';

export const VERSION = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

const SETUP_TOKEN_SECRET = 'setup-token';

export interface AppOptions {
  /** `MOONPIE_HOME`; defaults to the environment variable, then `~/moonpie-data`. */
  home?: string;
  log?: Partial<LogOptions>;
  logger?: Logger;
  /** Replaces the built-in LLM placement policy (the pool team's GPU scheduler plugs in here). */
  schedulerPolicy?: SchedulerPolicy;
  /** Feature areas owned by other teams: pool, generators, monitor, agents. */
  extensions?: ServerExtension[];
  /** Extra web search backends; `settings.web_tools.search_provider` picks one by name. */
  searchProviders?: SearchProvider[];
  /** Test hook for the web tools' outbound fetches. */
  webFetchOverrides?: Partial<GuardedFetchOptions>;
  /** Test hook for the fetch of remote media URLs in LLM requests (a resolver, addresses to treat as public). */
  llmMediaFetchOverrides?: Partial<GuardedFetchOptions>;
  /** Test hooks for model downloads (resolver, extra hosts, plain http). Code only: never from requests or config. */
  modelDownloadHooks?: ModelDownloadHooks;
  /** Test hooks for the model library (a fake Hugging Face, free disk, the user's home). Code only. */
  modelLibraryHooks?: LibraryHooks;
  /** Test hooks of the Dataset Library's Hub client. */
  datasetHubHooks?: import('./generators/training/library/hub.js').DatasetHubHooks;
  /** Test hook for outgoing mail (a CA for a self-signed test SMTP server). Code only. */
  smtpOverrides?: Partial<SmtpOptions>;
}

export interface App {
  ctx: AppContext;
  /** Bind the listeners and start background work. */
  start(): Promise<void>;
  /** Drain requests, stop children, close the database. Safe to call twice. */
  stop(): Promise<void>;
}

/** The parts of the context that exist without any network or child process: what the CLI commands need. */
export interface CoreContext {
  paths: Paths;
  config: ConfigStore;
  secrets: Secrets;
  db: Database;
  audit: AuditLog;
  users: UserStore;
  keys: KeyStore;
  accounts: Accounts;
  setup: SetupState;
  mailer: Mailer;
  emailCodes: EmailCodes;
  /** What a staged restore replaced (and what it left alone) when this data directory was opened. */
  restore: AppliedRestore;
}

function setupState(db: Database, secrets: Secrets): SetupState {
  const isComplete = (): boolean => db.get<{ value: string }>("SELECT value FROM settings WHERE key = 'setup_complete'")?.value === '1';
  // The one-time token lives in secrets/ (0700) as a 0600 file for the owner to read; it is never logged (the start
  // log names the file). Writing an existing token back resets its mode, whatever a restore or a copy left it at.
  if (isComplete()) secrets.remove(SETUP_TOKEN_SECRET);
  else secrets.write(SETUP_TOKEN_SECRET, secrets.read(SETUP_TOKEN_SECRET) ?? randomToken(24));
  return {
    isComplete,
    tokenMatches: (token) => {
      const expected = secrets.read(SETUP_TOKEN_SECRET);
      return Boolean(token && expected && constantTimeEqual(token, expected));
    },
    complete: () => {
      db.run("INSERT INTO settings (key, value, updated_at) VALUES ('setup_complete', '1', ?) ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at", nowS());
      secrets.remove(SETUP_TOKEN_SECRET);
    },
  };
}

/** Open the data directory: layout, staged restore, config, secrets, migrated database. No listeners, no children. */
export function openCore(home?: string, options: { smtpOverrides?: Partial<SmtpOptions> } = {}): CoreContext {
  const paths = pathsFor(resolveHome(home));
  ensureLayout(paths);
  const restore = applyStagedRestore(paths);
  const config = new ConfigStore(paths.config);
  const secrets = new Secrets(paths);
  const db = new Database(paths.dbFile);
  db.migrate();
  const users = new UserStore(db, secrets);
  const keys = new KeyStore(db);
  return {
    paths,
    config,
    secrets,
    db,
    audit: new AuditLog(db),
    users,
    keys,
    accounts: new Accounts(users, keys),
    setup: setupState(db, secrets),
    mailer: new Mailer(() => config.settings, secrets, options.smtpOverrides),
    emailCodes: new EmailCodes(db, secrets),
    restore,
  };
}

export async function createApp(options: AppOptions = {}): Promise<App> {
  const core = openCore(options.home, { smtpOverrides: options.smtpOverrides });
  const { paths, config, secrets, db } = core;
  const settings = () => config.settings;
  const log =
    options.logger ??
    createLogger(paths, { level: options.log?.level ?? config.settings.logging.level, destination: options.log?.destination ?? 'stdout' });

  if (core.restore.applied.length || core.restore.skipped.length) {
    log.warn({ applied: core.restore.applied, skipped: core.restore.skipped }, 'a staged restore was applied at start');
    core.audit.record({ action: 'system.restore_applied', actor: 'system', detail: { applied: core.restore.applied.length, skipped: core.restore.skipped } });
  }
  const limits = new RateLimits(settings);
  const supervisor = new Supervisor(paths);
  const models = new ModelRegistry(config);
  const replicas = new ReplicaManager(config, models, supervisor, secrets, db, log, paths.state);
  const queue = new QueueManager(replicas, settings);
  const accounts = core.accounts;
  accounts.modelId = (name) => models.resolve(name)?.id;
  queue.accounts = (subject) => accounts.queueAccount(subject);
  const usage = new UsageRecorder(db, limits, settings);
  usage.accountOfKey = (keyId) => core.keys.rootUserId(`key:${keyId}`);
  const sessions = new SessionStore(db, () => settings().auth.session_idle_s);
  const batches = new BatchRunner(db, core.keys, core.users, settings, log);

  const tunnel = new TunnelService(supervisor, secrets, settings);
  const services: Omit<AppContext, 'llm'> = {
    version: VERSION,
    startedAt: nowS(),
    paths,
    log,
    config,
    secrets,
    db,
    audit: core.audit,
    users: core.users,
    sessions,
    passkeys: new PasskeyService(db, settings),
    keys: core.keys,
    accounts,
    loginThrottle: new LoginThrottle(settings, knownAddressesIn(db)),
    mailer: core.mailer,
    emailCodes: core.emailCodes,
    accountLimits: new AccountLimits(),
    limits,
    streams: new StreamLimiter(settings),
    routes: new RouteRegistry(),
    supervisor,
    models,
    replicas,
    queue,
    usage,
    batches,
    tunnel,
    proxyTrust: new ConfiguredProxyTrust({ entries: () => settings().network.trusted_proxies, tunnelPid: () => tunnel.pid() }),
    setup: core.setup,
    credentialPolicies: new Map(),
    accountWork: new Map(),
    incognito: new IncognitoHub(settings),
    listeners: [],
  };
  const gateway = new LlmGateway(services, options.llmMediaFetchOverrides);
  const ctx: AppContext = { ...services, llm: gateway };
  if (options.datasetHubHooks) ctx.datasetHubHooks = options.datasetHubHooks;
  batches.attach(gateway);
  const webTools = new WebTools(settings, options.webFetchOverrides);
  const modelDownloads = new ModelDownloads(paths, config, log, options.modelDownloadHooks);
  for (const provider of options.searchProviders ?? []) webTools.registerProvider(provider);
  const policy: SchedulerPolicy = options.schedulerPolicy ?? new DefaultSchedulerPolicy();
  const extensions = options.extensions ?? [];
  for (const extension of extensions) if (extension.configSchema) config.registerSection(extension.configSchema.section, extension.configSchema.schema);
  const http = new HttpServer(ctx);

  ctx.routes.addAll(authRoutes(ctx));
  ctx.routes.addAll(whoamiRoutes(ctx));
  ctx.routes.addAll(modelDownloadRoutes(ctx, modelDownloads));
  const modelLibrary = new ModelLibrary(ctx, modelDownloads, options.modelLibraryHooks);
  ctx.modelLibrary = modelLibrary;
  ctx.routes.addAll(modelLibraryRoutes(ctx, modelLibrary));
  ctx.routes.addAll(keyRoutes(ctx));
  ctx.routes.addAll(systemRoutes(ctx));
  ctx.routes.addAll(logRoutes(ctx));
  ctx.routes.addAll(mailRoutes(ctx));
  ctx.routes.addAll(downloadRoutes(ctx));
  ctx.routes.addAll(networkRoutes(ctx));
  ctx.routes.addAll(setupBriefRoutes(ctx));
  ctx.routes.addAll(llmRoutes(ctx, webTools));
  ctx.routes.addAll(decisionsRoutes(ctx));
  ctx.routes.addAll(incognitoRoutes(ctx.incognito));
  // Built per request from the registry, so the routes extensions add when they register are in it too.
  ctx.routes.addAll(openapiRoutes(ctx, extensions));
  // The MCP server (src/mcp/, docs/MCP.md): coding agents use the same routes through tools.
  ctx.routes.addAll(mcpRoutes(ctx, extensions));
  ctx.routes.addAll(chatHistoryRoutes(ctx));

  // Queue, replicas and scheduler only talk through these events, so any of the three can be replaced.
  const onDemand = (signal: DemandSignal): void => policy.onDemand(signal);
  queue.on('demand', onDemand);
  replicas.on('capacity', (modelId) => queue.dispatch(modelId));
  replicas.on('failed', (modelId, error, last) => {
    log.error({ model: modelId, error }, 'replica failed');
    // A scheduler that retries (elsewhere, or after a back-off) keeps the queue; it fails it when it gives the model up.
    if (last && !policy.retriesFailedLoads?.(modelId)) queue.failModel(modelId, `${modelId} could not be started; try again later`);
  });
  supervisor.on('state', (id, state) => log.info({ service: id, state }, 'service state'));
  config.on('change', (change) => {
    log.level = change.current.settings.logging.level;
    if (change.restartRequired.length) log.warn({ sections: change.restartRequired }, 'config change needs a restart to take effect');
    replicas.syncExternal();
    policy.onConfigChange?.();
  });
  config.on('error', (error) => log.error({ err: error }, 'ignored an invalid config.json edit'));

  let maintenance: NodeJS.Timeout | null = null;
  let started = false;
  let stopped = false;
  let stopSystemdWatchdog: (() => void) | null = null;

  return {
    ctx,
    async start() {
      if (started) return;
      started = true;
      for (const extension of extensions) await extension.register(ctx);
      replicas.syncExternal();
      await http.start();
      // A frozen event loop stops every listener: measure it, log stalls, and feed systemd's watchdog if the unit
      // has one (SEC-F07).
      loopWatchdog.start((stall) => log.warn({ stall_ms: stall.ms }, 'the event loop was blocked; every request waited'));
      stopSystemdWatchdog = startSystemdWatchdog(process.env, (message) => log.info(message));
      await policy.start({
        replicas,
        models,
        config: () => config.value,
        demand: (modelId) => queue.demand(modelId),
        log: (level, message, detail) => log[level](detail ?? {}, message),
        failQueue: (modelId, message) => queue.failModel(modelId, message),
      });
      const resumed = batches.resume();
      if (resumed > 0) log.info({ batches: resumed }, 'resumed unfinished batches');
      if (config.settings.tunnel.enabled && ctx.tunnel.canStart()) await ctx.tunnel.start();
      config.watch();
      maintenance = setInterval(() => {
        sessions.prune();
        core.emailCodes.prune();
        usage.prune();
        batches.prune();
        core.audit.prune(config.settings.logging.retention_days);
      }, 3_600_000);
      maintenance.unref();
      // Built-in updates: a background check only while settings.updates.enabled is on (it reads the setting each time).
      ctx.updater?.start();
      for (const extension of extensions) await extension.start?.(ctx);
      if (!core.setup.isComplete()) log.warn({ token_file: `${paths.secrets}/${SETUP_TOKEN_SECRET}` }, 'setup is not complete: open the web UI and paste the one-time setup token from token_file (readable by the service user only)');
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      if (maintenance) clearInterval(maintenance);
      ctx.updater?.stop();
      stopSystemdWatchdog?.();
      config.close();
      for (const extension of [...extensions].reverse()) await extension.stop?.(ctx);
      batches.stop();
      await modelDownloads.stop();
      await http.stop();
      queue.close();
      await policy.stop();
      await replicas.stopAll();
      await supervisor.stopAll();
      limits.close();
      db.close();
      log.info('stopped');
    },
  };
}

export type { AppContext, ServerExtension, SetupState } from './context.js';
export type { RouteDef, RouteContext, RouteAuth, UpgradeDef, ProfileSelector } from './http/registry.js';
export { API_PROFILES, ADMIN_PROFILES, ALL_PROFILES } from './http/registry.js';
export { ApiError } from './http/errors.js';
export type { SchedulerPolicy, SchedulerHost } from './llm/policy.js';
export { DefaultSchedulerPolicy } from './llm/policy.js';
export type { ReplicaControl, ReplicaEvents, SlotLease } from './llm/replicas.js';
export type { ChildSpec, HealthCheck, RestartPolicy } from './supervisor/child.js';
export { SupervisedChild } from './supervisor/child.js';
export { Supervisor } from './supervisor/supervisor.js';
export type { QueueTicket, AcquireRequest, SlotSource, SlotConstraint } from './queue/manager.js';
export { QueueManager } from './queue/manager.js';
export { FairQueue } from './queue/fair-queue.js';
export type { Principal } from './auth/principal.js';
export { principalAllows, principalActor } from './auth/principal.js';
export type { SearchProvider } from './llm/web-tools.js';
export type { ModelDownloadHooks } from './admin/model-download.js';
export type { LibraryHooks } from './models/library.js';
export type { LlmGateway, Admission, JsonCall, JsonResult, StreamCall, GatewayStream } from './llm/gateway.js';
export type { GenerationUsage } from './llm/usage-extract.js';
export { RotatingLog } from './util/logfile.js';
export { guardedFetch, SsrfError } from './util/ssrf.js';
export { importLegacyUsage, LEGACY_USAGE_BUCKET } from './usage/legacy-import.js';
export type { LegacyUsageImportOptions, LegacyUsageImportResult } from './usage/legacy-import.js';
export { runDoctor, formatDoctorReport } from './doctor.js';
export type { DoctorReport, Finding } from './doctor.js';
