import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { AgentsConfigSchema, type AgentsConfig, type MonitorFleet } from '@moonpie/shared';
import type { AppContext, ServerExtension } from '../context.js';
import { ADMIN_PROFILES, API_PROFILES } from '../http/registry.js';
import { WebTools } from '../llm/web-tools.js';
import { monitorHooks } from '../monitor/hooks.js';
import type { GuardedFetchOptions, Resolver } from '../util/ssrf.js';
import { agentsConfig, maxModeFor } from './config.js';
import { EgressProxy } from './egress-proxy.js';
import { FleetManager } from './fleets.js';
import { ProjectService } from './projects.js';
import { agentMemoryRoutes } from './memory-routes.js';
import { ProjectHooksStore } from './project-hooks.js';
import { agentRoutes, type AgentHttp } from './routes.js';
import { detectSandbox, type Sandbox } from './sandbox.js';
import { RunSlots, SessionManager } from './sessions.js';
import { AgentStore } from './store.js';
import type { GeneratorsExtension } from '../generators/index.js';

export interface AgentsExtensionOptions {
  /** The generators extension: server-side sessions then get the media tools (`./media.ts`). */
  generators?: GeneratorsExtension;
  /** Test hooks. Never derived from request data. */
  test?: {
    /** Addresses the egress proxy and the clone check treat as public (a local fixture server). */
    allowAddresses?: readonly string[];
    resolver?: Resolver;
    /** Let `git.url` be `http://` (a local dumb-HTTP fixture). */
    gitAllowHttp?: boolean;
    webFetchOverrides?: Partial<GuardedFetchOptions>;
    /** How often open event streams and WebSockets re-check their credential (ms). */
    revalidateMs?: number;
  };
}

/** What the module exposes to tests and to other server code. Filled in by `register`. */
export interface AgentsServices {
  config: () => AgentsConfig;
  store: AgentStore;
  sandbox: () => Sandbox;
  egress: EgressProxy;
  projects: ProjectService;
  sessions: SessionManager;
  fleets: FleetManager;
  slots: RunSlots;
}

export interface AgentsExtension extends ServerExtension {
  /** Null until `register` ran, and when `agents.enabled` is false. */
  services: AgentsServices | null;
  /** Counts for the monitor (`MonitorFleet` without the fields the monitor derives). */
  fleetStats(): Omit<MonitorFleet, 'available' | 'tokens_per_s'>;
}

/**
 * Projects, server-side agent sessions, fleets and the remote workspace (ARCHITECTURE section 11).
 * Wired in `src/extensions.ts`; everything else lives in this directory.
 */
/** How often finished fleets past their retention are removed. */
export const FLEET_PRUNE_INTERVAL_MS = 3_600_000;

export function agentsExtension(options: AgentsExtensionOptions = {}): AgentsExtension {
  let http: AgentHttp | null = null;
  let onConfigChange: (() => void) | null = null;
  let pruneTimer: NodeJS.Timeout | null = null;

  const extension: AgentsExtension = {
    name: 'agents',
    configSchema: { section: 'agents', schema: AgentsConfigSchema },
    services: null,

    fleetStats() {
      const services = extension.services;
      if (!services) return { sessions_running: 0, sessions_waiting: 0, sessions_awaiting_permission: 0, sessions_total: 0, fleets_running: 0, tokens_total: 0 };
      const live = services.sessions.stats();
      const totals = services.store.totals();
      return {
        sessions_running: live.running,
        sessions_waiting: live.waiting + services.slots.waiting(),
        sessions_awaiting_permission: live.awaitingPermission,
        sessions_total: totals.sessions,
        fleets_running: services.fleets.running(),
        tokens_total: totals.tokens,
      };
    },

    async register(ctx: AppContext) {
      const config = (): AgentsConfig => agentsConfig(ctx);
      if (!config().enabled) {
        ctx.log.info('agents module is turned off (agents.enabled = false)');
        return;
      }
      const store = new AgentStore(ctx.db, ctx.secrets);
      // `GET /api/auth/whoami` reports these under `policy.agents` (the same numbers as `/api/agents/info`).
      ctx.credentialPolicies.set('agents', (principal) => {
        const current = config();
        return {
          max_mode: maxModeFor(current, principal),
          default_mode: current.sessions.default_mode,
          max_turns: current.sessions.max_turns,
          max_concurrent: current.sessions.max_concurrent_per_key,
          max_projects: current.projects.max_per_key,
          fleet_max_tasks: current.fleets.max_tasks,
          fleet_max_concurrency: current.fleets.max_concurrency,
        };
      });

      // A unix socket path is limited to about 100 bytes; fall back to a private temp directory for long homes. The
      // per-project sockets (`p/<16 hex>/proxy.sock`) must fit too.
      let egressDir = join(ctx.paths.state, 'agents', 'egress');
      if (Buffer.byteLength(join(egressDir, 'p', '0'.repeat(16), 'proxy.sock')) > 100) egressDir = mkdtempSync(join(tmpdir(), 'moonpie-egress-'));
      const egress = new EgressProxy({
        dir: egressDir,
        allowHosts: () => config().sandbox.egress_hosts,
        onRequest: (info) => {
          // A refusal by the allow-list is the owner's rule working: logged (without the path) so it can be widened.
          if (!info.allowed && info.reason?.includes('egress allow-list')) ctx.log.info({ project: info.project, host: info.host, port: info.port }, 'egress proxy: host not on agents.sandbox.egress_hosts');
        },
        resolver: options.test?.resolver, allowAddresses: options.test?.allowAddresses, ...(options.test?.allowAddresses?.length ? { allowPorts: 'any' as const } : {}) });
      try {
        await egress.start();
      } catch (error) {
        ctx.log.error({ err: error }, 'the egress proxy for sandboxes could not start; sandboxes will have no network');
      }

      const sandboxDeps = {
        config,
        home: ctx.paths.home,
        stateDir: join(ctx.paths.state, 'agents', 'sandbox'),
        egressDir: (projectDir?: string) => {
          if (!egress.running) return null;
          // Projects live at <projects>/<id>: each gets a proxy socket of its own, so its traffic is counted for it.
          if (projectDir && resolve(dirname(projectDir)) === resolve(ctx.paths.projects)) return egress.dirFor(basename(projectDir));
          return egress.dir;
        },
        log: (message: string, detail?: Record<string, unknown>) => ctx.log.warn(detail ?? {}, message),
      };
      let sandbox = await detectSandbox(sandboxDeps);
      // The egress allow-list is read by the proxy on every request: changing it needs no new sandbox.
      const sandboxFingerprint = (): string => JSON.stringify([{ ...config().sandbox, egress_hosts: null }, config().allow_unsandboxed]);
      const getSandbox = (): Sandbox => sandbox;
      // Backend, binds and the unsandboxed switch are decided once per configuration, not per command.
      let fingerprint = sandboxFingerprint();
      onConfigChange = () => {
        const next = sandboxFingerprint();
        if (next === fingerprint) return;
        fingerprint = next;
        void detectSandbox(sandboxDeps).then((detected) => {
          sandbox = detected;
          ctx.log.info({ backend: detected.info.backend, secure: detected.info.secure }, 'sandbox configuration changed');
        });
      };
      ctx.config.on('change', onConfigChange);

      const slots = new RunSlots(() => ({ max: config().sessions.max_concurrent, perOwner: config().sessions.max_concurrent_per_key }));
      const webTools = new WebTools(() => ctx.config.settings, options.test?.webFetchOverrides);
      let sessions: SessionManager | null = null;
      const projects = new ProjectService({
        ctx,
        store,
        config,
        sandbox: getSandbox,
        closing: async (projectId) => {
          await http?.closeProject(projectId);
          await sessions?.closeProject(projectId);
        },
        git: { allowHttp: options.test?.gitAllowHttp, allowAddresses: options.test?.allowAddresses },
      });
      const hooks = new ProjectHooksStore(ctx.paths.home);
      sessions = new SessionManager({ ctx, store, projects, config, sandbox: getSandbox, webTools, slots, media: options.generators, hooks });
      const fleets = new FleetManager({ ctx, store, projects, sessions, slots, config });
      extension.services = { config, store, sandbox: getSandbox, egress, projects, sessions, fleets, slots };

      const profiles = config().expose_public_api ? API_PROFILES : ADMIN_PROFILES;
      http = agentRoutes({ ctx, store, config, sandbox: getSandbox, projects, sessions, fleets, slots, hooks, egressStats: (projectId) => egress.statsFor(projectId), ...(options.test?.revalidateMs ? { revalidateMs: options.test.revalidateMs } : {}) }, profiles);
      ctx.routes.addAll(http.routes);
      ctx.routes.addAll(agentMemoryRoutes(ctx, profiles));
      ctx.routes.addUpgrade({ prefix: '/api/sessions/', profiles, handler: http.upgrade });
      ctx.routes.addUpgrade({ prefix: '/api/projects/', profiles, handler: http.upgrade });
      monitorHooks(ctx).setAgentsProvider(() => extension.fleetStats());
    },

    start(ctx: AppContext) {
      const services = extension.services;
      if (!services) return;
      const info = services.sandbox().info;
      ctx.log[info.secure ? 'info' : 'warn']({ backend: info.backend, cgroup_limits: info.cgroup_limits, network_modes: info.network_modes }, `agent sandbox: ${info.detail}`);
      const interrupted = services.sessions.recover();
      const resumed = services.fleets.resume();
      if (interrupted > 0 || resumed.requeued > 0 || resumed.interrupted > 0) {
        ctx.log.info({ sessions_interrupted: interrupted, fleet_tasks_requeued: resumed.requeued, fleet_tasks_interrupted: resumed.interrupted }, 'recovered agent work of the previous run');
      }
      services.fleets.prune();
      // Finished fleets older than `agents.fleets.retention_days` go every hour, not only at a start: a server that
      // runs for months would otherwise keep them all, and a changed retention would wait for a restart.
      pruneTimer = setInterval(() => {
        try {
          extension.services?.fleets.prune();
        } catch (error) {
          ctx.log.warn({ err: error instanceof Error ? error.message : String(error) }, 'fleet retention prune failed');
        }
      }, FLEET_PRUNE_INTERVAL_MS);
      pruneTimer.unref();
      services.projects.start();
      services.sessions.start();
    },

    async stop(ctx: AppContext) {
      const services = extension.services;
      if (!services) return;
      if (onConfigChange) ctx.config.off('change', onConfigChange);
      if (pruneTimer) clearInterval(pruneTimer);
      pruneTimer = null;
      monitorHooks(ctx).setAgentsProvider(null);
      await services.fleets.stop();
      await services.sessions.stop();
      await http?.stop();
      services.projects.stop();
      await services.egress.stop();
      extension.services = null;
    },
  };
  return extension;
}

export type { Sandbox } from './sandbox.js';
export { SafeFs } from './safe-fs.js';
export { SandboxedEnvironment } from './environment.js';
