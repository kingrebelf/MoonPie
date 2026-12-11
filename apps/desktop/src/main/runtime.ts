/**
 * Builds the configuration of an agent from the app's settings: which server and model, sampling (global, per model,
 * per session), context size, custom instructions (global, per workspace, per session), permission rules, enabled tools, skills, MCP servers and (when the session opted in) computer control.
 * Sessions and fleets both go through here so an agent behaves the same wherever it runs.
 */
import nodePath from 'node:path';
import { FilePermissionStore, FileSessionRecall, LlmClient, createServerWebSearch, type AgentConfig, type ComputerController, type Environment, type HookSpec, type Scheduler, type Tool } from '@moonpie/harness';
import { desktopNotifier, type ChatDeps, type SchedulerRequest } from './agent-notify.js';
import { tuningAgentConfig, tuningLlmOptions } from '../shared/agent-tuning.js';
import { composeInstructions, resolveSampling, samplingRequest, type SamplingOverride, type SamplingValues } from '../shared/agent-prefs.js';
import { workspaceKey, type EnvSpec, type PermissionMode, type RuleSet } from '../shared/types.js';
import { modelContextWindow } from '../shared/model-context.js';
import { withComputerPolicy } from './computer/policy.js';
import { BROWSER_TOOL_NAME } from './browser/tool.js';
import { withBrowserPolicy } from './browser/policy.js';
import type { AppContext } from './context.js';
import type { McpService } from './mcp.js';
import { HEADER_INCOGNITO } from '@moonpie/shared';
import { incognitoFetch } from './incognito.js';
import { llmBaseUrl } from './server-api.js';
import type { Servers } from './servers.js';
import type { SkillsService } from './skills.js';

export interface AgentRequest {
  serverId: string | null;
  model: string;
  env: Environment;
  spec: EnvSpec;
  mode: PermissionMode;
  computer?: ComputerController | null;
  /**
   * The incognito session id of an incognito session (`inc_...`, docs/INCOGNITO.md): the agent saves no memories
   * and no transcript, and every LLM, media and web-search call carries the incognito header.
   */
  incognito?: string | null;
  /** Nobody is watching (a fleet task): the agent may not draft schedules. */
  unattended?: boolean;
  /**
   * The session's permission mode as it is now (it can change after the agent is built, `SessionManager.setMode`), so a
   * drafted schedule is capped at the current mode, not the one the session started with. Default: `mode`.
   */
  modeNow?: () => PermissionMode;
  /** The desktop session the agent belongs to: it gets the `browser` tool (main/browser/), one browser per session. */
  sessionId?: string | null;
  /** Custom instructions of the session (added after the global and workspace ones). */
  instructions?: string | null;
  /** Sampling of the session: wins over the model's and the global values. */
  sampling?: SamplingOverride | null;
}

function withInstructions(text: string | undefined): { appendSystemPrompt?: string } {
  return text ? { appendSystemPrompt: text } : {};
}

export class Runtime {
  private readonly clients = new Map<string, LlmClient>();
  readonly permissionStore: FilePermissionStore;
  /** Extra tools for agents of a server: the media tools (main/media.ts). Set once at start-up. */
  mediaTools: ((serverId: string | null, incognito?: string | null) => Promise<Tool[]>) | null = null;
  /** `schedule_task` backend (main/agent-notify.ts). Set once the local schedules are loaded. */
  scheduler: ((req: SchedulerRequest) => Scheduler) | null = null;
  /** The `browser` tool for a session's agent (main/browser/service.ts). Set once at start-up. */
  browserTools: ((sessionId: string, denyRules: readonly string[]) => Tool[]) | null = null;
  /** Close a session's browser (the session was deleted). */
  closeBrowser: ((sessionId: string) => void) | null = null;
  /** The user's hooks for a workspace (main/hooks.ts, docs/HOOKS.md). Set once at start-up. */
  hooks: ((spec: EnvSpec) => HookSpec[]) | null = null;

  constructor(
    private readonly ctx: AppContext,
    private readonly servers: Servers,
    private readonly mcp: McpService,
    private readonly skills: SkillsService,
  ) {
    this.permissionStore = new FilePermissionStore(nodePath.join(ctx.paths.harness, 'permissions.json'));
    // One lazily built index of the session files for every agent (docs/MEMORY-RECALL.md). Incognito sessions have no
    // file, and deleted ones drop out at the next search.
    this.recall = new FileSessionRecall({ dir: ctx.paths.sessions });
  }

  private readonly recall: FileSessionRecall;

  contextWindow(model: string): number {
    const s = this.ctx.settings.value;
    return modelContextWindow(s.models[model], s.defaults.contextWindow);
  }

  supportsImages(model: string): boolean {
    return this.ctx.settings.value.models[model]?.vision !== false;
  }

  /** Sampling a model runs with: the global values, then the model's own, then the session's (shared/agent-prefs.ts). */
  sampling(model: string, session?: SamplingOverride | null): SamplingValues {
    const s = this.ctx.settings.value;
    return resolveSampling(s.sampling, s.models[model]?.sampling, session);
  }

  /** Custom instructions of an agent working in `spec`: global, then the workspace's, then the session's. */
  instructions(spec: EnvSpec | null, session?: string | null): string | undefined {
    const s = this.ctx.settings.value.instructions;
    return composeInstructions({ global: s.global, workspace: spec ? s.workspaces[workspaceKey(spec)] : null, session });
  }

  /**
   * One client per server + model + sampling, shared by every agent that uses that combination. An incognito
   * session gets a client of its own that sends the incognito header with each call.
   */
  llm(serverId: string | null, model: string, incognito?: string | null, sessionSampling?: SamplingOverride | null): LlmClient {
    const auth = this.servers.auth(serverId);
    const s = this.sampling(model, sessionSampling);
    const req = samplingRequest(s);
    const tuning = tuningLlmOptions(this.ctx.settings.value.agentTuning);
    const key = JSON.stringify([auth.url, auth.apiKey?.slice(-6), model, s, this.supportsImages(model), tuning]);
    let client = incognito ? undefined : this.clients.get(key);
    if (!client) {
      client = new LlmClient({
        baseUrl: llmBaseUrl(auth.url),
        apiKey: auth.apiKey ?? undefined,
        model,
        ...req,
        supportsImages: this.supportsImages(model),
        ...tuning,
        headers: { 'user-agent': 'moonpie-desktop', ...(incognito ? { [HEADER_INCOGNITO]: incognito } : {}) },
      });
      if (incognito) return client;
      this.clients.set(key, client);
      if (this.clients.size > 16) this.clients.delete(this.clients.keys().next().value!);
    }
    return client;
  }

  /** How `notify_me` and the local schedules reach the server's linked chats. */
  get chats(): ChatDeps {
    return {
      auth: (serverId) => this.servers.auth(serverId),
      scopes: (serverId) => this.servers.get(serverId)?.scopes ?? null,
      chatsEnabled: () => this.ctx.settings.value.notifications.chats,
    };
  }

  workspaceRules(spec: EnvSpec): RuleSet {
    return this.ctx.settings.value.permissions.workspaces[workspaceKey(spec)] ?? { allow: [], ask: [], deny: [] };
  }

  async config(req: AgentRequest): Promise<AgentConfig> {
    const s = this.ctx.settings.value;
    const auth = this.servers.auth(req.serverId);
    const profile = this.servers.get(req.serverId);
    const disabled = new Set<string>([...s.tools.disabled, ...s.mcp.disabledTools]);
    const browserEnabled = !!req.sessionId && !!this.browserTools && !disabled.has(BROWSER_TOOL_NAME);
    const rules = withBrowserPolicy(withComputerPolicy(this.workspaceRules(req.spec), { mode: req.mode, confirmInAsk: s.computer.confirmInAsk, computerEnabled: !!req.computer }), {
      mode: req.mode,
      autoApproveOpen: s.permissions.autoApproveWebFetch,
      autoSubmit: s.browser.autoSubmit,
      browserEnabled,
    });
    // "Auto-memory off": the agent still reads the memory index, but may not write memories on its own.
    if (!s.memory.auto) disabled.add('memory');
    // Recall of past sessions: those of the same workspace (environment and folder) only.
    const sessionRecall = s.memory.sessionRecall ? this.recall.scoped((meta) => meta.envId === req.env.id && meta.cwd === req.env.cwd) : undefined;
    const serverHasWebTools = profile?.scopes.includes('agents') || profile?.scopes.includes('admin');
    // Settings, "Agent tuning": compaction, loop detection, tool limits, sub-agents, web_fetch.
    const { askModeAllowsReadOnlyCommands, ...tuning } = tuningAgentConfig(s.agentTuning);
    const hooks = this.hooks?.(req.spec) ?? [];
    return {
      ...tuning,
      llm: this.llm(req.serverId, req.model, req.incognito, req.sampling),
      env: req.env,
      dataDir: this.ctx.paths.harness,
      memorySaveBeforeCompaction: s.memory.saveBeforeCompaction,
      ...(sessionRecall ? { sessionRecall } : {}),
      permissionMode: req.mode,
      permissions: {
        rules: { allow: rules.allow, ask: rules.ask, deny: rules.deny },
        protectedPaths: s.permissions.protectedPaths.enabled ? (s.permissions.protectedPaths.extra.length ? s.permissions.protectedPaths.extra : true) : false,
        store: this.permissionStore,
        autoApproveWebFetch: s.permissions.autoApproveWebFetch,
        // Settings > Permissions > Auto mode. web_fetch stays with autoApproveWebFetch above.
        autoPolicy: s.permissions.auto.policy,
        askModeAllowsReadOnlyCommands,
        // The agent here inherits the user's environment (tokens included) and has no sandbox: printing it asks.
        envReadsAsk: true,
      },
      extraTools: [
        ...(this.mediaTools ? await this.mediaTools(req.serverId, req.incognito).catch(() => []) : []),
        ...(browserEnabled ? this.browserTools!(req.sessionId!, rules.deny) : []),
      ],
      disabledTools: [...disabled],
      contextWindow: this.contextWindow(req.model),
      maxTurns: s.defaults.maxTurns,
      // Sub-agent profiles (Settings > Sub-agent profiles): a profile's model uses this server and key too.
      agentProfiles: s.agentProfiles.custom,
      builtinAgentProfiles: s.agentProfiles.builtins,
      contextWindowFor: (model) => this.contextWindow(model),
      skills: await this.skills.registryFor(req.env),
      mcp: this.mcp.manager,
      ...(req.computer ? { computer: req.computer, computerOptions: { maxScreenshotWidth: s.computer.maxWidth, maxScreenshotHeight: s.computer.maxHeight } } : {}),
      ...(serverHasWebTools ? { serverBaseUrl: auth.url, serverApiKey: auth.apiKey ?? undefined } : {}),
      // Incognito: web searches go through the server too, so they carry the header like every other call.
      ...(serverHasWebTools && req.incognito ? { webSearch: createServerWebSearch({ serverBaseUrl: auth.url, apiKey: auth.apiKey ?? undefined, fetch: incognitoFetch(req.incognito) }) } : {}),
      ...(req.incognito ? { incognito: true } : {}),
      // notify_me / schedule_task (docs/AGENTS.md). Never in incognito (the harness hides them there too).
      ...(() => {
        if (req.incognito) return {};
        const notifier = desktopNotifier(this.chats, req.serverId);
        const scheduler = !req.unattended && this.scheduler ? this.scheduler({ serverId: req.serverId, spec: req.spec, model: req.model, mode: req.modeNow ?? (() => req.mode) }) : undefined;
        return { ...(notifier ? { notifier } : {}), ...(scheduler ? { scheduler } : {}) };
      })(),
      // The user's hooks: global ones plus this workspace's (they run only where the agent may run commands).
      ...(hooks.length ? { hooks } : {}),
      ...withInstructions(this.instructions(req.spec, req.instructions)),
      // Titles and summaries do not need the model to think first.
      auxiliaryRequestBody: { chat_template_kwargs: { enable_thinking: false } },
      // Auto mode's reviewer (Settings > Permissions > Auto mode): decides calls that would otherwise ask in Auto mode.
      ...(s.permissions.auto.reviewer.enabled
        ? {
            permissionReviewer: {
              strictness: s.permissions.auto.reviewer.strictness,
              includeDangerous: s.permissions.auto.reviewer.includeDangerous,
              instructions: s.permissions.auto.reviewer.instructions,
              ...(s.permissions.auto.reviewer.model && s.permissions.auto.reviewer.model !== req.model ? { llm: this.llm(req.serverId, s.permissions.auto.reviewer.model, req.incognito) } : {}),
            },
          }
        : {}),
    };
  }
}
