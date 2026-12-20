import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import {
  FRONTIER_LABELS as HARNESS_LABELS,
  FrontierAgent,
  findFrontierBinary,
  frontierContext,
  frontierModels,
  frontierSignIn,
  frontierVersion,
  resumeCommand,
  loginCommand,
  type FrontierEvent,
  type FrontierModelChoice,
  type FrontierProvider,
  type HarnessEvent,
  type PermissionMode,
} from '@moonpie/harness';
import {
  FRONTIER_MODEL_IDS,
  FRONTIER_PROVIDER_IDS,
  FRONTIER_PROVIDER_LABELS,
  FrontierConfigSchema,
  parseFrontierModel,
  userScopes,
  type FrontierApproval,
  type FrontierConfig,
  type FrontierImageRequest,
  type FrontierImageResult,
  type FrontierProviderId,
  type FrontierProviderStatus,
  type FrontierSessionInfo,
  type FrontierSignInState,
  type FrontierStatus,
  type FrontierTerminalInfo,
  type Scope,
} from '@moonpie/shared';
import { isAdmin, principalAllows, type Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { ApiError, notFound } from '../http/errors.js';
import type { VirtualLlm, VirtualLlmRequest } from '../llm/gateway.js';
import { randomId } from '../util/crypto.js';
import { errorMessage, isRecord } from '../util/misc.js';
import { installPtyBridge, Terminal } from './terminal.js';

export const MCP_SERVER_NAME = 'moonpie';

const INSTALL_HINTS: Record<FrontierProviderId, string> = {
  claude: 'npm install -g @anthropic-ai/claude-code (or the native installer: curl -fsSL https://claude.ai/install.sh | bash)',
  codex: 'npm install -g @openai/codex',
  gemini: 'the Antigravity CLI (agy): see antigravity.google/docs/cli/install',
};

const POLICY: Record<FrontierProviderId, (cfg: FrontierConfig) => string | null> = {
  claude: () => null,
  codex: () => null,
  gemini: (cfg) => (cfg.gemini.unattended === 'never' ? 'Answers only when you drive it (chat, Live, meetings, its terminal); not as a background sub-agent.' : null),
};

/** The Moon-Pie account the CLI sign-ins belong to: the user behind a session or a key, else the key itself. */
export interface FrontierAccount {
  id: string;
  /** Folder-safe form of the id. */
  slug: string;
  userId: string | null;
  label: string;
  admin: boolean;
}

type Surface = 'chat' | 'live' | 'meeting' | 'agent' | 'subagent' | 'image';

interface CliSession {
  id: string;
  account: FrontierAccount;
  provider: FrontierProviderId;
  model: string | null;
  surface: Surface;
  title: string;
  cwd: string;
  agent: FrontierAgent | null;
  vendorSession: string | null;
  vendorModel: string | null;
  /** Conversation key (header) or the fingerprint of the conversation so far. */
  key: string | null;
  fingerprint: string | null;
  systemText: string;
  createdAt: number;
  lastActive: number;
  inTerminal: boolean;
  queue: Promise<unknown>;
  running: boolean;
  images: { id: string; path: string; mime: string; prompt: string | null }[];
}

interface OpenApproval {
  approval: FrontierApproval;
  account: string;
  session: CliSession;
  requestId: string;
}

interface Detected {
  binary: string | null;
  version: string | null;
  at: number;
}

/** Messages of an OpenAI chat request as plain role + text (+ pictures of the last user message). */
interface ChatTurn {
  role: string;
  text: string;
  images: { mimeType: string; data: string }[];
}

function messageParts(message: unknown): ChatTurn {
  const m = isRecord(message) ? message : {};
  const role = typeof m.role === 'string' ? m.role : 'user';
  const images: ChatTurn['images'] = [];
  let text = '';
  if (typeof m.content === 'string') text = m.content;
  else if (Array.isArray(m.content)) {
    for (const part of m.content) {
      if (!isRecord(part)) continue;
      if (part.type === 'text' && typeof part.text === 'string') text += part.text;
      else if (part.type === 'image_url') {
        const url = isRecord(part.image_url) ? part.image_url.url : part.image_url;
        const match = typeof url === 'string' ? /^data:([^;,]+);base64,(.+)$/s.exec(url) : null;
        if (match) images.push({ mimeType: match[1]!, data: match[2]! });
      }
    }
  }
  return { role: role === 'developer' ? 'system' : role, text, images };
}

function fingerprintOf(turns: readonly ChatTurn[]): string {
  const hash = createHash('sha256');
  for (const turn of turns) {
    if (turn.role === 'system') continue;
    hash.update(`${turn.role}\u0000${turn.text.replace(/\s+/g, ' ').trim()}\u0001`);
  }
  return hash.digest('hex').slice(0, 32);
}

/** The first prompt of a CLI session that joins a conversation already under way. */
function catchUpPrompt(history: readonly ChatTurn[], last: string): string {
  const lines = history
    .filter((turn) => turn.role !== 'system' && turn.text.trim())
    .slice(-40)
    .map((turn) => `${turn.role === 'assistant' ? 'Assistant' : turn.role === 'tool' ? 'Tool' : 'User'}: ${turn.text.trim()}`);
  if (!lines.length) return last;
  return `The conversation so far (it happened before you joined; continue it):\n\n${lines.join('\n\n')}\n\nThe new message:\n${last}`;
}

function sse(sink: { write(chunk: string): boolean }, payload: unknown): void {
  sink.write(`data: ${JSON.stringify(payload)}\n\n`);
}

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };

/**
 * The frontier CLIs on the server (docs/FRONTIER-CLIS.md): per-account sign-in folders, the CLI sessions behind chats,
 * Live, meetings, sub-agents and Image Studio, their approvals, and the terminals that show the CLIs' own screens.
 */
/** Context window of a CLI's default model, when the entry names none: Claude Code's models all run 1M (Dec 2026). */
const DEFAULT_CONTEXT: Record<FrontierProviderId, number> = { claude: 1_000_000, codex: 272_000, gemini: 1_000_000 };

export class FrontierService implements VirtualLlm {
  private readonly sessions = new Map<string, CliSession>();
  private readonly approvals = new Map<string, OpenApproval>();
  private approvalsVersion = 1;
  private readonly approvalWaiters = new Set<() => void>();
  private readonly detected = new Map<FrontierProviderId, Detected>();
  private readonly signIns = new Map<string, { state: FrontierSignInState; detail: string; at: number }>();
  /** Each account's models per CLI, as the CLI lists them (account id|provider). */
  private readonly choices = new Map<string, { models: FrontierModelChoice[]; at: number; pending: boolean }>();
  private readonly terminals = new Map<string, { terminal: Terminal; account: string; provider: FrontierProviderId; action: string; session: string | null }>();
  private readonly files = new Map<string, { account: string; path: string; mime: string }>();
  private reaper: NodeJS.Timeout | null = null;
  private bridge: string | null = null;

  /** Ids of the MCP keys made for admins' CLIs (see `isOwnMcpKey`). */
  private readonly mcpKeyIds = new Set<string>();

  constructor(private readonly ctx: AppContext) {}

  // ------------------------------------------------------------------ config and access

  cfg(): FrontierConfig {
    return FrontierConfigSchema.parse((this.ctx.config.value as { frontier?: unknown }).frontier ?? {});
  }

  private root(): string {
    return join(this.ctx.paths.home, 'frontier');
  }

  accountOf(principal: Principal): FrontierAccount {
    const user = this.ctx.accounts.ofPrincipal(principal);
    const admin = isAdmin(principal);
    if (user) return { id: `user:${user.id}`, slug: `user-${user.id.replace(/[^A-Za-z0-9_-]/g, '_')}`, userId: user.id, label: user.username, admin };
    if (principal.kind === 'key') return { id: `key:${principal.key.id}`, slug: `key-${principal.key.id.replace(/[^A-Za-z0-9_-]/g, '_')}`, userId: null, label: principal.key.name, admin };
    throw new ApiError(401, 'unauthorized', 'no account');
  }

  /** Throws unless the frontier CLIs are on and this caller may use them. */
  requireAccess(principal: Principal): FrontierAccount {
    const cfg = this.cfg();
    if (!cfg.enabled) throw new ApiError(404, 'not_found', 'the frontier CLIs are turned off on this server (settings: frontier.enabled)');
    if (!principalAllows(principal, 'llm')) throw new ApiError(403, 'forbidden', 'the frontier CLIs need the llm scope');
    if (cfg.allow === 'admins' && !isAdmin(principal) && !this.isOwnMcpKey(principal)) throw new ApiError(403, 'forbidden', 'only admins may use the frontier CLIs on this server (settings: frontier.allow)');
    return this.accountOf(principal);
  }

  /** The key Moon-Pie made for an admin's CLIs (their MCP connection) counts as that admin: one CLI may ask another. */
  private isOwnMcpKey(principal: Principal): boolean {
    return principal.kind === 'key' && this.mcpKeyIds.has(principal.key.id);
  }

  mayUse(principal: Principal): boolean {
    try {
      this.requireAccess(principal);
      return true;
    } catch {
      return false;
    }
  }

  /** The account's own home folder for the CLIs: their sign-ins, settings and saved sessions live here. */
  homeOf(account: FrontierAccount): string {
    const home = join(this.root(), 'accounts', account.slug, 'home');
    if (!existsSync(home)) {
      mkdirSync(home, { recursive: true, mode: 0o700 });
      chmodSync(join(this.root(), 'accounts', account.slug), 0o700);
    }
    // The CLIs refuse to start when their config folder is missing (Codex: "CODEX_HOME points to ..., but that path
    // does not exist"), so every folder envFor points at exists before anything runs.
    for (const sub of ['.claude', '.codex', '.gemini', '.config', join('.local', 'share'), join('.local', 'state'), join('.local', 'bin')]) {
      const dir = join(home, sub);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    return home;
  }

  private workDir(account: FrontierAccount, name: string): string {
    const dir = join(this.root(), 'accounts', account.slug, 'work', name);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  /**
   * The environment a CLI runs with: HOME and each CLI's config folder point into the account's own folder, so every
   * Moon-Pie account has its own sign-ins. API keys of the service are removed, so the CLIs use the subscriptions.
   */
  envFor(account: FrontierAccount, binary: string | null): Record<string, string | undefined> {
    const home = this.homeOf(account);
    const path = [binary ? dirname(binary) : null, join(home, '.local', 'bin'), process.env.PATH].filter(Boolean).join(':');
    return {
      HOME: home,
      USERPROFILE: home,
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
      CODEX_HOME: join(home, '.codex'),
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
      XDG_STATE_HOME: join(home, '.local', 'state'),
      PATH: path,
      MOONPIE_ACCOUNT: account.label,
      ANTHROPIC_API_KEY: undefined,
      ANTHROPIC_AUTH_TOKEN: undefined,
      CLAUDE_CODE_OAUTH_TOKEN: undefined,
      OPENAI_API_KEY: undefined,
      // Antigravity on an AI Studio key (`frontier.gemini.unattended: allow`) reads GEMINI_API_KEY from the service's
      // environment; on a personal Google sign-in no key is passed on.
      ...(this.cfg().gemini.unattended === 'allow' ? {} : { GEMINI_API_KEY: undefined, GOOGLE_API_KEY: undefined }),
      MOONPIE_HOME: undefined,
    };
  }

  // ------------------------------------------------------------------ detection

  private async detect(provider: FrontierProviderId, force = false): Promise<Detected> {
    const cached = this.detected.get(provider);
    if (cached && !force && Date.now() - cached.at < 5 * 60_000) return cached;
    const cfg = this.cfg();
    const binary = await findFrontierBinary(provider, cfg[provider].binary ?? undefined).catch(() => null);
    const version = binary ? await frontierVersion(binary).catch(() => null) : null;
    const entry = { binary, version, at: Date.now() };
    this.detected.set(provider, entry);
    return entry;
  }

  /** Detection without waiting (model lists): the cached answer, refreshed in the background. */
  private detectedNow(provider: FrontierProviderId): Detected | null {
    const cached = this.detected.get(provider);
    if (!cached || Date.now() - cached.at > 5 * 60_000) void this.detect(provider, true).catch(() => undefined);
    return cached ?? null;
  }

  private async signIn(account: FrontierAccount, provider: FrontierProviderId, binary: string, force = false): Promise<{ state: FrontierSignInState; detail: string }> {
    const key = `${account.id}|${provider}`;
    const cached = this.signIns.get(key);
    if (cached && !force && Date.now() - cached.at < 60_000) return cached;
    const env = { ...process.env, ...this.envFor(account, binary) } as NodeJS.ProcessEnv;
    for (const [name, value] of Object.entries(this.envFor(account, binary))) if (value === undefined) delete env[name];
    const result = await frontierSignIn(provider, binary, env).catch(() => ({ state: 'unknown' as const, detail: '' }));
    this.signIns.set(key, { ...result, at: Date.now() });
    return result;
  }

  /**
   * The CLI's own models this account can pick: what the CLI lists (refreshed in the background every 10 minutes, and
   * after a sign-in), then the owner's extra names from `frontier.<cli>.models`.
   */
  private choicesOf(account: FrontierAccount | null, provider: FrontierProviderId, binary: string | null): FrontierModelChoice[] {
    const cfg = this.cfg();
    const listed: FrontierModelChoice[] = [];
    if (account && binary) {
      const key = `${account.id}|${provider}`;
      const cached = this.choices.get(key);
      if (!cached || (!cached.pending && Date.now() - cached.at > 10 * 60_000)) {
        const entry = { models: cached?.models ?? [], at: Date.now(), pending: true };
        this.choices.set(key, entry);
        const env = { ...process.env, ...this.envFor(account, binary) } as NodeJS.ProcessEnv;
        for (const [name, value] of Object.entries(this.envFor(account, binary))) if (value === undefined) delete env[name];
        void frontierModels(provider, binary, env)
          .then((models) => { entry.models = models; })
          .catch(() => undefined)
          .finally(() => { entry.pending = false; entry.at = Date.now(); });
      }
      listed.push(...(this.choices.get(key)?.models ?? []));
    }
    for (const name of cfg[provider].models) if (!listed.some((m) => m.id === name)) listed.push({ id: name, label: name });
    return listed;
  }

  private modelsOf(provider: FrontierProviderId, cfg: FrontierConfig, account: FrontierAccount | null = null, binary: string | null = null): string[] {
    const id = FRONTIER_MODEL_IDS[provider];
    void cfg;
    return [id, ...this.choicesOf(account, provider, binary).map((m) => `${id}:${m.id}`)];
  }

  async status(principal: Principal, refresh = false): Promise<FrontierStatus> {
    const cfg = this.cfg();
    const account = this.requireAccess(principal);
    const providers: FrontierProviderStatus[] = [];
    for (const provider of FRONTIER_PROVIDER_IDS) {
      const found = await this.detect(provider, refresh);
      const sign = found.binary ? await this.signIn(account, provider, found.binary, refresh) : { state: 'signed_out' as const, detail: 'Not installed' };
      providers.push({
        provider,
        label: FRONTIER_PROVIDER_LABELS[provider],
        model_id: FRONTIER_MODEL_IDS[provider],
        enabled: cfg[provider].enabled,
        installed: found.binary !== null,
        binary: found.binary,
        version: found.version,
        sign_in: sign.state,
        sign_in_detail: sign.detail,
        models: this.modelsOf(provider, cfg, account, found.binary),
        policy: POLICY[provider](cfg),
        install_hint: INSTALL_HINTS[provider],
        images: provider !== 'claude',
      });
    }
    return { enabled: cfg.enabled, account: account.id, providers, sessions: this.sessionsOf(account), approvals: this.approvalsOf(account), terminal: cfg.terminal };
  }

  // ------------------------------------------------------------------ the virtual models

  owns(model: unknown): boolean {
    const parsed = parseFrontierModel(model);
    if (!parsed) return false;
    const cfg = this.cfg();
    return cfg.enabled && cfg[parsed.provider].enabled;
  }

  models(principal: Principal): Record<string, unknown>[] {
    const cfg = this.cfg();
    if (!cfg.enabled || !this.mayUse(principal)) return [];
    const out: Record<string, unknown>[] = [];
    for (const provider of FRONTIER_PROVIDER_IDS) {
      if (!cfg[provider].enabled) continue;
      const found = this.detectedNow(provider);
      if (!found?.binary) continue;
      let account: FrontierAccount | null = null;
      try {
        account = this.accountOf(principal);
      } catch {
        account = null;
      }
      const base = FRONTIER_MODEL_IDS[provider];
      const entries: { id: string; choice: FrontierModelChoice | null }[] = [
        { id: base, choice: null },
        ...this.choicesOf(account, provider, found.binary).map((choice) => ({ id: `${base}:${choice.id}`, choice })),
      ];
      for (const { id, choice } of entries) {
        out.push({
          id,
          object: 'model',
          created: 0,
          owned_by: 'frontier',
          aliases: [],
          label: `${FRONTIER_PROVIDER_LABELS[provider]}${choice ? ` · ${choice.label}` : ''}`,
          engine: 'frontier-cli',
          context_length: choice?.context ?? DEFAULT_CONTEXT[provider],
          max_context_length: choice?.context ?? DEFAULT_CONTEXT[provider],
          capabilities: { chat: true, embeddings: false, vision: true },
          frontier: {
            provider,
            group: FRONTIER_PROVIDER_LABELS[provider],
            model: choice ? choice.id : null,
            model_label: choice ? choice.label : cfg[provider].default_model ? cfg[provider].default_model : 'Its default model',
            ...(choice?.description ? { description: choice.description } : {}),
            version: found.version,
            policy: POLICY[provider](cfg),
          },
        });
      }
    }
    return out;
  }

  /** Refuse Gemini with nobody driving it (Google's consumer terms), unless the owner allowed it. */
  private checkAttended(provider: FrontierProviderId, attended: boolean): void {
    if (provider !== 'gemini' || attended) return;
    if (this.cfg().gemini.unattended === 'allow') return;
    throw new ApiError(403, 'forbidden', 'Gemini (Antigravity) only answers when a person drives it on a personal Google plan. Ask it yourself in chat, Live or a meeting, or have the owner set frontier.gemini.unattended to "allow" after signing Antigravity in with an AI Studio API key.');
  }

  private async binaryOf(provider: FrontierProviderId): Promise<string> {
    const found = await this.detect(provider);
    if (!found.binary) throw new ApiError(503, 'model_unavailable', `${FRONTIER_PROVIDER_LABELS[provider]} is not installed on the server. Install it: ${INSTALL_HINTS[provider]}`);
    return found.binary;
  }

  /** The URL of Moon-Pie's own MCP server as the CLIs on this machine reach it, and a key for the account. */
  private mcpFor(account: FrontierAccount): { name: string; url: string; headers: Record<string, string> } | null {
    if (!this.cfg().attach_mcp || !this.ctx.config.settings.mcp.enabled || !account.userId) return null;
    const listener = this.ctx.listeners.find((entry) => entry.profile === 'full');
    if (!listener) return null;
    const host = listener.host === '0.0.0.0' || listener.host === '::' || listener.host === '' ? '127.0.0.1' : listener.host.includes(':') ? `[${listener.host}]` : listener.host;
    const key = this.mcpKey(account);
    if (!key) return null;
    return { name: MCP_SERVER_NAME, url: `http://${host}:${listener.port}/mcp`, headers: { Authorization: `Bearer ${key}` } };
  }

  /**
   * A Moon-Pie API key the account's CLIs use for the MCP server: made once per account (named "Frontier CLIs"), with
   * the account's own scopes minus admin and key management, kept in the account's folder (0600).
   */
  private mcpKey(account: FrontierAccount): string | null {
    if (!account.userId) return null;
    const file = join(this.root(), 'accounts', account.slug, 'mcp-key');
    const user = this.ctx.users.get(account.userId);
    if (!user) return null;
    try {
      if (existsSync(file)) {
        const plaintext = readFileSync(file, 'utf8').trim();
        const found = this.ctx.keys.verify(plaintext);
        if (found && 'key' in found && found.key && this.ctx.keys.usable(found.key)) {
          if (userScopes(user).includes('admin')) this.mcpKeyIds.add(found.key.id);
          return plaintext;
        }
      }
    } catch {
      /* make a new one */
    }
    const scopes = userScopes(user).filter((scope): scope is Scope => scope !== 'admin' && scope !== 'keys:manage' && scope !== 'downloads:publish');
    const created = this.ctx.keys.create({ name: 'Frontier CLIs', scopes, note: 'Made by Moon-Pie for the frontier CLIs\' MCP connection (docs/FRONTIER-CLIS.md).' }, `user:${account.userId}`);
    this.homeOf(account);
    writeFileSync(file, created.key, { mode: 0o600 });
    if (userScopes(user).includes('admin')) this.mcpKeyIds.add(created.api_key.id);
    return created.key;
  }

  private otherProviders(provider: FrontierProviderId): FrontierProvider[] {
    const cfg = this.cfg();
    return FRONTIER_PROVIDER_IDS.filter((p) => p !== provider && cfg[p].enabled && this.detected.get(p)?.binary);
  }

  /** Make the agent of a session (a CLI process starts on its first turn). */
  private async agentFor(session: CliSession, mode: PermissionMode, systemExtra: string): Promise<FrontierAgent> {
    if (session.agent) return session.agent;
    if (session.inTerminal) throw new ApiError(409, 'conflict', 'this CLI session is open in a terminal; close the terminal first');
    this.makeRoom(session.account, session.id);
    const cfg = this.cfg();
    const binary = await this.binaryOf(session.provider);
    // A cached "not signed in" is checked again: the person may have just signed in with the terminal still open.
    let signIn = await this.signIn(session.account, session.provider, binary);
    if (signIn.state === 'signed_out') signIn = await this.signIn(session.account, session.provider, binary, true);
    if (signIn.state === 'signed_out') {
      throw new ApiError(503, 'model_unavailable', `${FRONTIER_PROVIDER_LABELS[session.provider]} is not signed in for your account yet. Open CLIs in the sidebar, press Sign in on its card and follow the steps in the terminal, then try again.`);
    }
    const mcp = this.mcpFor(session.account);
    const providerCfg = cfg[session.provider];
    const localModels = this.ctx.models.list().filter((model) => !model.embeddings).slice(0, 12).map((model) => `${model.id}${model.label ? ` (${model.label})` : ''}`);
    const systemAppend = frontierContext({
      provider: session.provider,
      surface: session.surface,
      person: session.account.label,
      ...(mcp ? { mcpServerName: mcp.name } : {}),
      localModels,
      otherFrontier: this.otherProviders(session.provider),
      extra: systemExtra,
    });
    const args = session.provider === 'gemini' ? cfg.gemini.args : undefined;
    const agent = new FrontierAgent({
      provider: session.provider,
      driver: {
        binary,
        ...(args ? { args } : {}),
        extraArgs: providerCfg.extra_args,
        cwd: session.cwd,
        env: this.envFor(session.account, binary),
        ...(session.model ?? providerCfg.default_model ? { model: (session.model ?? providerCfg.default_model)! } : {}),
        systemAppend,
        ...(mcp ? { mcpServers: [mcp] } : {}),
        clientName: 'moonpie',
        clientVersion: this.ctx.version,
        onStderr: (line) => this.ctx.log.debug({ frontier: session.provider, session: session.id, line }, 'frontier cli stderr'),
        onExit: (code, signal) => this.ctx.log.info({ frontier: session.provider, session: session.id, code, signal }, 'frontier cli exited'),
      },
      permissionMode: mode,
      ...(session.vendorSession ? { resume: session.vendorSession } : {}),
      interactionTimeoutMs: cfg.approval_timeout_minutes * 60_000,
      onEvent: (event) => this.onAgentEvent(session, event),
      onImage: this.imageListener(session),
      onVendorSession: (id, model) => {
        session.vendorSession = id;
        if (model) session.vendorModel = model;
        this.persist(session.account);
      },
    });
    session.agent = agent;
    return agent;
  }

  /** At most `max_processes` CLI processes per account: close the account's longest-idle session to make room. */
  private makeRoom(account: FrontierAccount, keep: string): void {
    const max = this.cfg().max_processes;
    const live = [...this.sessions.values()].filter((s) => s.account.id === account.id && s.agent && s.id !== keep);
    const terminals = [...this.terminals.values()].filter((t) => t.account === account.id && !t.terminal.exited).length;
    let over = live.length + terminals + 1 - max;
    if (over <= 0) return;
    for (const session of live.filter((s) => !s.running).sort((a, b) => a.lastActive - b.lastActive)) {
      if (over <= 0) break;
      void this.closeAgent(session);
      over -= 1;
    }
    if (over > 0) throw new ApiError(429, 'queue_full', `this account already runs ${max} CLI processes; wait for one to finish or raise frontier.max_processes`);
  }

  private async closeAgent(session: CliSession): Promise<void> {
    const agent = session.agent;
    session.agent = null;
    if (agent) {
      session.vendorSession = agent.vendorSessionId ?? session.vendorSession;
      await agent.dispose().catch(() => undefined);
    }
  }

  private newSession(account: FrontierAccount, provider: FrontierProviderId, model: string | null, surface: Surface, title: string, cwd?: string): CliSession {
    const id = `cli_${randomId(12)}`;
    const session: CliSession = {
      id,
      account,
      provider,
      model,
      surface,
      title: title.replace(/\s+/g, ' ').trim().slice(0, 80) || FRONTIER_PROVIDER_LABELS[provider],
      cwd: cwd ?? this.workDir(account, id),
      agent: null,
      vendorSession: null,
      vendorModel: null,
      key: null,
      fingerprint: null,
      systemText: '',
      createdAt: Date.now(),
      lastActive: Date.now(),
      inTerminal: false,
      queue: Promise.resolve(),
      running: false,
      images: [],
    };
    this.sessions.set(id, session);
    return session;
  }

  /** Answer a chat request on a CLI. */
  async handle(request: VirtualLlmRequest): Promise<unknown> {
    const parsed = parseFrontierModel(request.body.model);
    if (!parsed) throw notFound('no such model');
    if (request.kind !== 'chat') throw new ApiError(400, 'invalid_request', `${FRONTIER_PROVIDER_LABELS[parsed.provider]} answers on /v1/chat/completions only`);
    const account = this.requireAccess(request.principal);
    this.checkAttended(parsed.provider, request.attended);
    const turns = (Array.isArray(request.body.messages) ? request.body.messages : []).map(messageParts);
    const lastUserIndex = turns.map((turn) => turn.role).lastIndexOf('user');
    if (lastUserIndex < 0) throw new ApiError(400, 'invalid_request', 'send at least one user message');
    const last = turns[lastUserIndex]!;
    const history = turns.slice(0, lastUserIndex);
    const systemText = turns.filter((turn) => turn.role === 'system').map((turn) => turn.text).join('\n\n').trim();
    const metadata = isRecord(request.body.metadata) ? request.body.metadata : {};
    const surfaceRaw = typeof metadata.moonpie_surface === 'string' ? metadata.moonpie_surface : 'chat';
    const surface: Surface = (['chat', 'live', 'meeting', 'agent', 'subagent', 'image'] as const).find((s) => s === surfaceRaw) ?? 'chat';
    const modelName = parsed.model ?? null;

    // Same conversation as before (by its id, or because the history matches what the CLI already saw): carry on.
    const fingerprint = fingerprintOf(history);
    const key = request.conversation ? `${parsed.provider}|${modelName ?? ''}|${request.conversation}` : null;
    let session = [...this.sessions.values()].find(
      (s) => s.account.id === account.id && s.provider === parsed.provider && s.model === modelName && !s.inTerminal && (key ? s.key === key : s.fingerprint === fingerprint && history.length > 0),
    );
    let prompt = last.text;
    if (!session) {
      session = this.newSession(account, parsed.provider, modelName, surface, last.text);
      session.key = key;
      session.systemText = systemText;
      prompt = catchUpPrompt(history, last.text);
    } else if (systemText && systemText !== session.systemText) {
      prompt = `[Moon-Pie's instructions for this conversation changed:]\n${systemText}\n\n[The message:]\n${last.text}`;
      session.systemText = systemText;
    }
    const target = session;
    const mode: PermissionMode = ({ ask: 'ask', edits: 'auto', plan: 'plan', bypass: 'bypass' } as const)[this.cfg()[parsed.provider].chat_approvals];
    // One turn at a time per session; a second request on the same conversation waits for the first.
    const run = target.queue.then(() => this.runChatTurn(target, request, prompt, last.images, mode, systemText));
    target.queue = run.catch(() => undefined);
    const result = await run;
    target.fingerprint = fingerprintOf([...history, last, { role: 'assistant', text: result.text, images: [] }]);
    return result.body;
  }

  private async runChatTurn(session: CliSession, request: VirtualLlmRequest, prompt: string, images: ChatTurn['images'], mode: PermissionMode, systemExtra: string): Promise<{ text: string; body: unknown }> {
    const agent = await this.agentFor(session, mode, systemExtra);
    agent.setPermissionMode(mode);
    const id = `chatcmpl-${randomId(20)}`;
    const created = Math.floor(Date.now() / 1000);
    const model = String(request.body.model);
    const sink = request.sink;
    let reasoning = '';
    const chunk = (delta: Record<string, unknown>, extra: Record<string, unknown> = {}): void => {
      if (!sink) return;
      if (!sink.opened) sink.open();
      sse(sink, { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: null }], ...extra });
    };
    const think = (text: string): void => {
      reasoning += text;
      chunk({ reasoning_content: text });
    };
    if (sink) {
      sink.open();
      chunk({ role: 'assistant', content: '' }, { moonpie: { frontier: { session: session.id, provider: session.provider } } });
    }
    const unsubscribe = agent.on((event) => {
      switch (event.type) {
        case 'text_delta':
          chunk({ content: event.text });
          return;
        case 'thinking_delta':
          think(event.text);
          return;
        case 'tool_call_started':
          think(`\n▸ ${event.summary}\n`);
          return;
        case 'tool_call_finished':
          if (!event.ok) think(`  ✗ ${event.outcome === 'aborted' ? 'stopped' : 'failed'}\n`);
          return;
        case 'permission_requested':
          think(`\n⏸ Waiting for your approval: ${event.summary}\n`);
          chunk({}, { moonpie: { approval: this.approvalOf(session, event.requestId) } });
          return;
        case 'permission_resolved':
          think(event.decision === 'deny' ? '  ✗ declined\n' : '  ✓ approved\n');
          return;
        default:
          return;
      }
    });
    const onAbort = (): void => agent.abort('the client went away');
    request.signal.addEventListener('abort', onAbort, { once: true });
    session.running = true;
    session.lastActive = Date.now();
    let text = '';
    try {
      const result = await agent.run({ text: prompt, images });
      text = result.finalText;
      // Pictures the CLI made this turn go into the answer as links the account can open.
      const pictures = await this.collectImages(session);
      if (pictures.length) {
        const links = pictures.map((p) => `\n\n![${p.prompt ?? 'picture'}](${p.url})`).join('');
        text += links;
        chunk({ content: links });
      }
      if (result.status === 'error' && !text) throw new ApiError(502, 'upstream_error', result.error?.message ?? 'the CLI failed');
      const usage = { prompt_tokens: result.usage.promptTokens, completion_tokens: result.usage.completionTokens, total_tokens: result.usage.totalTokens };
      if (sink) {
        sse(sink, { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: result.status === 'aborted' ? 'stop' : 'stop' }], usage });
        sink.write('data: [DONE]\n\n');
        sink.end();
        return { text, body: undefined };
      }
      return {
        text,
        body: { id, object: 'chat.completion', created, model, choices: [{ index: 0, message: { role: 'assistant', content: text, ...(reasoning ? { reasoning_content: reasoning } : {}) }, finish_reason: 'stop' }], usage, moonpie: { frontier: { session: session.id, provider: session.provider } } },
      };
    } catch (error) {
      if (sink && sink.opened) {
        sse(sink, { error: { message: errorMessage(error), type: error instanceof ApiError ? error.code : 'frontier_cli_error' } });
        sink.end();
        return { text, body: undefined };
      }
      throw error;
    } finally {
      unsubscribe();
      request.signal.removeEventListener('abort', onAbort);
      session.running = false;
      session.lastActive = Date.now();
      this.persist(session.account);
    }
  }

  // ------------------------------------------------------------------ approvals

  private approvalOf(session: CliSession, requestId: string): FrontierApproval | null {
    return this.approvals.get(`${session.id}.${requestId}`)?.approval ?? null;
  }

  private onAgentEvent(session: CliSession, event: HarnessEvent): void {
    session.lastActive = Date.now();
    if (event.type === 'permission_requested') {
      const id = `${session.id}.${event.requestId}`;
      this.approvals.set(id, {
        account: session.account.id,
        session,
        requestId: event.requestId,
        approval: {
          id,
          session_id: session.id,
          provider: session.provider,
          surface: session.surface,
          title: event.summary,
          reason: event.reason,
          risk: event.risk,
          dangerous: event.dangerous,
          can_always: event.suggestedRule !== null,
          args: event.args,
          created_at: Date.now(),
        },
      });
      this.bumpApprovals();
    } else if (event.type === 'permission_resolved') {
      if (this.approvals.delete(`${session.id}.${event.requestId}`)) this.bumpApprovals();
    }
  }

  private bumpApprovals(): void {
    this.approvalsVersion += 1;
    for (const waiter of [...this.approvalWaiters]) waiter();
  }

  approvalsOf(account: FrontierAccount): FrontierApproval[] {
    return [...this.approvals.values()].filter((open) => open.account === account.id).map((open) => open.approval);
  }

  /** The account's open approvals; with `since` equal to the current version, waits up to `waitS` for a change. */
  async listApprovals(principal: Principal, since: number | null, waitS: number, signal: AbortSignal): Promise<{ version: number; approvals: FrontierApproval[] }> {
    const account = this.requireAccess(principal);
    if (since !== null && since === this.approvalsVersion && waitS > 0) {
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer);
          this.approvalWaiters.delete(done);
          signal.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, Math.min(waitS, 55) * 1000);
        this.approvalWaiters.add(done);
        signal.addEventListener('abort', done, { once: true });
      });
    }
    return { version: this.approvalsVersion, approvals: this.approvalsOf(account) };
  }

  answerApproval(principal: Principal, id: string, decision: 'allow_once' | 'allow_always' | 'deny', feedback?: string): FrontierApproval {
    const account = this.requireAccess(principal);
    const open = this.approvals.get(id);
    if (!open || open.account !== account.id) throw notFound('no such approval (it may have been answered or timed out)');
    const ok = open.session.agent?.resolvePermission(open.requestId, { decision, ...(feedback ? { feedback } : {}) }) ?? false;
    if (!ok) {
      this.approvals.delete(id);
      this.bumpApprovals();
      throw notFound('the CLI no longer waits for this approval');
    }
    return open.approval;
  }

  // ------------------------------------------------------------------ sessions

  private info(session: CliSession): FrontierSessionInfo {
    const waiting = [...this.approvals.values()].some((open) => open.session === session);
    return {
      id: session.id,
      provider: session.provider,
      surface: session.surface,
      title: session.title,
      vendor_session: session.agent?.vendorSessionId ?? session.vendorSession,
      model: session.vendorModel ?? session.model,
      cwd: session.cwd,
      state: waiting ? 'waiting' : session.running ? 'running' : session.agent ? 'idle' : 'closed',
      in_terminal: session.inTerminal,
      created_at: session.createdAt,
      last_active_at: session.lastActive,
    };
  }

  sessionsOf(account: FrontierAccount): FrontierSessionInfo[] {
    return [...this.sessions.values()].filter((s) => s.account.id === account.id).sort((a, b) => b.lastActive - a.lastActive).map((s) => this.info(s));
  }

  listSessions(principal: Principal): FrontierSessionInfo[] {
    return this.sessionsOf(this.requireAccess(principal));
  }

  async closeSession(principal: Principal, id: string, forget: boolean): Promise<void> {
    const account = this.requireAccess(principal);
    const session = this.sessions.get(id);
    if (!session || session.account.id !== account.id) throw notFound('no such CLI session');
    session.agent?.abort('closed');
    await this.closeAgent(session);
    if (forget) this.sessions.delete(id);
    this.persist(account);
  }

  /** Sessions survive a restart (without their processes) so chats and terminals carry on with the CLI's own saved session. */
  private persist(account: FrontierAccount): void {
    try {
      const rows = [...this.sessions.values()]
        .filter((s) => s.account.id === account.id && (s.agent?.vendorSessionId ?? s.vendorSession))
        .map((s) => ({ id: s.id, provider: s.provider, model: s.model, surface: s.surface, title: s.title, cwd: s.cwd, vendor: s.agent?.vendorSessionId ?? s.vendorSession, vendorModel: s.vendorModel, key: s.key, fingerprint: s.fingerprint, systemText: s.systemText.slice(0, 20_000), createdAt: s.createdAt, lastActive: s.lastActive }))
        .slice(0, 200);
      const file = join(this.root(), 'accounts', account.slug, 'sessions.json');
      this.homeOf(account);
      writeFileSync(file, JSON.stringify({ account, rows }), { mode: 0o600 });
    } catch (error) {
      this.ctx.log.warn({ err: errorMessage(error) }, 'frontier: could not save the session list');
    }
  }

  private restore(): void {
    const dir = join(this.root(), 'accounts');
    if (!existsSync(dir)) return;
    for (const slug of readdirSync(dir)) {
      try {
        const file = join(dir, slug, 'sessions.json');
        if (!existsSync(file)) continue;
        const saved = JSON.parse(readFileSync(file, 'utf8')) as { account: FrontierAccount; rows: Record<string, unknown>[] };
        for (const row of saved.rows) {
          if (Date.now() - Number(row.lastActive) > 14 * 86_400_000) continue;
          const session = this.newSession(saved.account, row.provider as FrontierProviderId, (row.model as string | null) ?? null, row.surface as Surface, String(row.title), String(row.cwd));
          this.sessions.delete(session.id);
          session.id = String(row.id);
          session.vendorSession = (row.vendor as string | null) ?? null;
          session.vendorModel = (row.vendorModel as string | null) ?? null;
          session.key = (row.key as string | null) ?? null;
          session.fingerprint = (row.fingerprint as string | null) ?? null;
          session.systemText = String(row.systemText ?? '');
          session.createdAt = Number(row.createdAt);
          session.lastActive = Number(row.lastActive);
          this.sessions.set(session.id, session);
        }
      } catch {
        /* a broken list: start without it */
      }
    }
  }

  // ------------------------------------------------------------------ sub-agents (local agents and MCP clients ask a frontier CLI)

  /**
   * One task for a frontier CLI, start to finish (the `ask_frontier_agent` tool of local agents and of the MCP server).
   * Approvals go to the account's approvals tray like any other; unattended runs get them declined unless `autoAllow`.
   */
  async runTask(principal: Principal, input: { provider: FrontierProviderId; task: string; model?: string | null; attended: boolean; mode?: PermissionMode; cwd?: string; title?: string; session?: string | null }, signal?: AbortSignal): Promise<{ session: string; status: string; text: string }> {
    const account = this.requireAccess(principal);
    this.checkAttended(input.provider, input.attended);
    let session = input.session ? this.sessions.get(input.session) : undefined;
    if (session && (session.account.id !== account.id || session.provider !== input.provider)) session = undefined;
    session ??= this.newSession(account, input.provider, input.model ?? null, 'subagent', input.title ?? input.task, input.cwd);
    const target = session;
    const run = target.queue.then(async () => {
      const agent = await this.agentFor(target, input.mode ?? 'ask', '');
      agent.setPermissionMode(input.mode ?? 'ask');
      const onAbort = (): void => agent.abort('cancelled');
      signal?.addEventListener('abort', onAbort, { once: true });
      target.running = true;
      try {
        const result = await agent.run(input.task);
        const pictures = await this.collectImages(target);
        const text = result.finalText + pictures.map((p) => `\n\n![${p.prompt ?? 'picture'}](${p.url})`).join('');
        return { session: target.id, status: result.status, text: result.status === 'error' && !text ? `failed: ${result.error?.message ?? 'the CLI failed'}` : text };
      } finally {
        target.running = false;
        target.lastActive = Date.now();
        signal?.removeEventListener('abort', onAbort);
        this.persist(account);
      }
    });
    target.queue = run.catch(() => undefined);
    return run;
  }

  // ------------------------------------------------------------------ pictures

  /** Pictures the CLI made since the last look: image events plus new picture files in its folder. */
  private async collectImages(session: CliSession): Promise<{ url: string; mime: string; prompt: string | null }[]> {
    const out: { url: string; mime: string; prompt: string | null }[] = [];
    for (const image of session.images.splice(0)) out.push({ url: `/v1/frontier/files/${image.id}`, mime: image.mime, prompt: image.prompt });
    return out;
  }

  private rememberFile(account: FrontierAccount, path: string, mime: string): string {
    const id = `fimg_${randomId(16)}`;
    this.files.set(id, { account: account.id, path, mime });
    return id;
  }

  file(principal: Principal, id: string): { path: string; mime: string } {
    const account = this.requireAccess(principal);
    const file = this.files.get(id);
    if (!file || file.account !== account.id || !existsSync(file.path)) throw notFound('no such file');
    return { path: file.path, mime: file.mime };
  }

  private imageListener(session: CliSession): (image: Extract<FrontierEvent, { type: 'image' }>) => void {
    // Synchronous on purpose: the picture is in `session.images` before the turn's result is read.
    return (image) => {
      try {
        const dir = this.workDir(session.account, `${session.id}-pictures`);
        const ext = image.mimeType === 'image/jpeg' ? '.jpg' : image.mimeType === 'image/webp' ? '.webp' : '.png';
        const path = join(dir, `${Date.now()}-${randomId(6)}${ext}`);
        if (image.data) writeFileSync(path, Buffer.from(image.data, 'base64'));
        else if (image.path && existsSync(image.path)) copyFileSync(image.path, path);
        else return;
        const id = this.rememberFile(session.account, path, image.mimeType);
        session.images.push({ id, path, mime: image.mimeType, prompt: image.prompt ?? null });
      } catch (error) {
        this.ctx.log.warn({ err: errorMessage(error) }, 'frontier: could not keep a picture');
      }
    };
  }

  /**
   * Make pictures with Codex (ChatGPT's image model) or Antigravity (Nano Banana) for Image Studio: one CLI turn per
   * picture in a read-only folder, the picture from the CLI's image event or the new file it wrote.
   */
  async images(principal: Principal, request: FrontierImageRequest & { provider: 'codex' | 'gemini'; prompt: string; count: number; size: string; images: string[]; model: string | null }, signal: AbortSignal): Promise<FrontierImageResult> {
    const account = this.requireAccess(principal);
    // Image Studio is a person pressing Generate: attended.
    this.checkAttended(request.provider, true);
    const session = this.newSession(account, request.provider, request.model, 'image', `Picture: ${request.prompt}`);
    const before = new Set<string>();
    const shape = request.size === 'portrait' ? 'portrait (2:3)' : request.size === 'landscape' ? 'landscape (3:2)' : 'square (1:1)';
    const inputs = request.images.flatMap((url) => {
      const match = /^data:([^;,]+);base64,(.+)$/s.exec(url);
      return match ? [{ mimeType: match[1]!, data: match[2]! }] : [];
    });
    const instruction = `Make ${request.count === 1 ? 'one picture' : `${request.count} different pictures`} with your built-in image generation tool, ${shape}${inputs.length ? ', starting from the attached picture(s)' : ''}. Do not write code, do not search, do not edit other files. If your tool saves files, save them in the current folder. Then answer in one short line. The picture: ${request.prompt}`;
    const agent = await this.agentFor(session, 'plan', '');
    // Image generation needs no approvals; anything else it asks for is declined.
    const out: FrontierImageResult = { provider: request.provider, images: [], text: '' };
    for (const name of readdirSync(session.cwd)) before.add(name);
    const onAbort = (): void => agent.abort('cancelled');
    signal.addEventListener('abort', onAbort, { once: true });
    session.running = true;
    try {
      const result = await agent.run({ text: instruction, images: inputs });
      out.text = result.finalText;
      if (result.status === 'error' && !result.finalText) throw new ApiError(502, 'upstream_error', result.error?.message ?? 'the CLI failed');
      await new Promise((resolve) => setTimeout(resolve, 200));
      // Files the CLI wrote into its folder.
      for (const name of readdirSync(session.cwd)) {
        if (before.has(name) || !IMAGE_EXT.has(extname(name).toLowerCase())) continue;
        const path = join(session.cwd, name);
        if (!statSync(path).isFile()) continue;
        const mime = MIME[extname(name).toLowerCase()] ?? 'image/png';
        session.images.push({ id: this.rememberFile(account, path, mime), path, mime, prompt: request.prompt });
      }
      for (const image of session.images.splice(0)) out.images.push({ url: `/v1/frontier/files/${image.id}`, mime_type: image.mime, prompt: image.prompt ?? request.prompt });
      if (!out.images.length) throw new ApiError(502, 'upstream_error', `${FRONTIER_PROVIDER_LABELS[request.provider]} did not make a picture${out.text ? `: ${out.text.slice(0, 300)}` : ''}`);
      return out;
    } finally {
      signal.removeEventListener('abort', onAbort);
      session.running = false;
      await this.closeAgent(session);
      this.persist(account);
    }
  }

  /** Bytes of a file the account may read (for Image Studio's "keep in the library"). */
  async fileBytes(principal: Principal, id: string): Promise<{ data: Buffer; mime: string }> {
    const file = this.file(principal, id);
    return { data: await readFile(file.path), mime: file.mime };
  }

  // ------------------------------------------------------------------ terminals

  openTerminal(principal: Principal, input: { provider: FrontierProviderId; action: 'login' | 'open' | 'resume'; session?: string | undefined; cols: number; rows: number }): Promise<FrontierTerminalInfo> {
    return this.openTerminalFor(this.requireAccess(principal), input);
  }

  private async openTerminalFor(account: FrontierAccount, input: { provider: FrontierProviderId; action: 'login' | 'open' | 'resume'; session?: string | undefined; cols: number; rows: number }): Promise<FrontierTerminalInfo> {
    const cfg = this.cfg();
    if (!cfg.terminal) throw new ApiError(403, 'forbidden', 'terminals are turned off on this server (settings: frontier.terminal)');
    // Gemini's own screen is the person driving it: allowed.
    const binary = await this.binaryOf(input.provider);
    let cwd = this.workDir(account, 'terminal');
    let command: string[];
    let title: string;
    let session: CliSession | null = null;
    if (input.action === 'resume') {
      session = input.session ? (this.sessions.get(input.session) ?? null) : null;
      if (!session || session.account.id !== account.id) throw notFound('no such CLI session');
      if (session.running) throw new ApiError(409, 'conflict', 'this CLI session is working; wait for it to finish or stop it first');
      await this.closeAgent(session);
      cwd = session.cwd;
      const args = input.provider === 'gemini' ? [] : [];
      command = [...resumeCommand(input.provider, binary, session.vendorSession), ...args];
      title = `${HARNESS_LABELS[input.provider]} · ${session.title}`;
      session.inTerminal = true;
    } else if (input.action === 'login') {
      command = loginCommand(input.provider, binary);
      title = `${HARNESS_LABELS[input.provider]} sign-in`;
    } else {
      command = [binary];
      title = HARNESS_LABELS[input.provider];
    }
    this.makeRoom(account, session?.id ?? '');
    this.bridge ??= installPtyBridge(this.ctx.paths.state);
    const env = { ...process.env } as NodeJS.ProcessEnv;
    for (const [name, value] of Object.entries(this.envFor(account, binary))) {
      if (value === undefined) delete env[name];
      else env[name] = value;
    }
    const terminal = new Terminal(this.bridge, 'python3', {
      command,
      cwd,
      env,
      cols: input.cols,
      rows: input.rows,
      title,
      onExit: () => {
        if (session) session.inTerminal = false;
        this.signIns.delete(`${account.id}|${input.provider}`);
        this.choices.delete(`${account.id}|${input.provider}`);
        setTimeout(() => this.terminals.delete(terminal.id), 10 * 60_000).unref();
      },
    });
    this.terminals.set(terminal.id, { terminal, account: account.id, provider: input.provider, action: input.action, session: session?.id ?? null });
    return { id: terminal.id, provider: input.provider, action: input.action, title, socket: `/api/frontier/terminals/${terminal.id}/ws`, created_at: terminal.createdAt };
  }

  listTerminals(principal: Principal): FrontierTerminalInfo[] {
    const account = this.requireAccess(principal);
    return [...this.terminals.values()]
      .filter((t) => t.account === account.id && !t.terminal.exited)
      .map((t) => ({ id: t.terminal.id, provider: t.provider, action: t.action, title: t.terminal.title, socket: `/api/frontier/terminals/${t.terminal.id}/ws`, created_at: t.terminal.createdAt }));
  }

  terminalFor(principal: Principal, id: string): Terminal {
    const account = this.requireAccess(principal);
    const entry = this.terminals.get(id);
    if (!entry || entry.account !== account.id) throw notFound('no such terminal');
    return entry.terminal;
  }

  closeTerminal(principal: Principal, id: string): void {
    this.terminalFor(principal, id).kill();
  }

  // ------------------------------------------------------------------ lifecycle

  start(): void {
    this.restore();
    for (const provider of FRONTIER_PROVIDER_IDS) void this.detect(provider).catch(() => undefined);
    this.reaper = setInterval(() => {
      const idleMs = this.cfg().idle_minutes * 60_000;
      for (const session of this.sessions.values()) {
        if (session.agent && !session.running && Date.now() - session.lastActive > idleMs) void this.closeAgent(session);
      }
    }, 60_000);
    this.reaper.unref();
  }

  async stop(): Promise<void> {
    if (this.reaper) clearInterval(this.reaper);
    for (const session of this.sessions.values()) await this.closeAgent(session);
    for (const { terminal } of this.terminals.values()) terminal.kill();
  }

}
