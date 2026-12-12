import type { PlatformPath } from 'node:path';
import type { Environment, OsName } from '../env/types.js';
import type { PermissionMode, Risk } from '../types.js';
import { makePathContext, pathFacts, resolvePath, type PathContext, type PathFacts } from './paths.js';
import { parseRule, ruleMatches, tryParseRules, type PermissionRule, type RuleSubject } from './rules.js';
import { classifyCommand, classifyPowerShell, hasDangerousAssignment, type CommandClassification, type CommandTag } from './shell-classify.js';
import type { PermissionStore } from './store.js';

export interface PermissionRuleSet {
  allow?: string[];
  deny?: string[];
  ask?: string[];
}

/**
 * The kinds of action Auto mode's policy covers. Shell-command kinds are the classifier's tags (`CommandTag`); the
 * rest are tool calls: `edit_workspace` (edit/write inside the workspace), `workspace_commands` (builds, tests and
 * other commands confined to the workspace), `web_fetch`, `web_search`, `notify` (`notify_me`), `mcp_write` (MCP
 * tools that may change data) and `computer` (mouse and keyboard). `read_outside` and `write_outside` cover the file
 * tools as well as shell commands.
 */
export type AutoCategory = CommandTag | 'edit_workspace' | 'workspace_commands' | 'web_fetch' | 'web_search' | 'notify' | 'mcp_write' | 'computer';

/** Per kind of action: in Auto mode, run it without asking (`allow`) or ask first (`ask`). */
export type AutoPolicy = Partial<Record<AutoCategory, 'allow' | 'ask'>>;

/** Every kind, in a stable order. */
export const AUTO_CATEGORIES: readonly AutoCategory[] = [
  'read_outside', 'edit_workspace', 'write_outside', 'delete', 'delete_recursive', 'workspace_commands', 'run_outside', 'install', 'network',
  'remote_read', 'remote_exec', 'git_sync', 'git_push', 'git_branches', 'containers', 'processes', 'unknown', 'web_fetch', 'web_search', 'notify',
  'mcp_write', 'computer',
];

/** What Auto mode does when the host sets no policy: the behaviour before the policy existed. */
export const DEFAULT_AUTO_POLICY: Readonly<Record<AutoCategory, 'allow' | 'ask'>> = Object.freeze({
  read_outside: 'ask', edit_workspace: 'allow', write_outside: 'ask', delete: 'ask', delete_recursive: 'ask', workspace_commands: 'allow',
  run_outside: 'ask', install: 'ask', network: 'ask', remote_read: 'ask', remote_exec: 'ask', git_sync: 'ask', git_push: 'ask', git_branches: 'ask',
  containers: 'ask', processes: 'ask', unknown: 'ask', web_fetch: 'ask', web_search: 'allow', notify: 'allow', mcp_write: 'ask', computer: 'ask',
});

/**
 * Danger-level findings a policy may lift. Everything else on the danger list (sudo, force pushes, `git reset --hard`,
 * data sent to the network, ...) always asks in Auto mode, and catastrophic commands and protected paths are refused.
 */
const LIFTABLE_DANGER: ReadonlySet<CommandTag> = new Set(['delete_recursive']);

export interface PermissionEngineOptions {
  mode?: PermissionMode;
  /** Directories the agent may freely read and (in auto mode) edit. */
  workspaceRoots: string[];
  cwd?: string;
  home?: string;
  os?: OsName;
  /** `powershell` switches the command classifier. */
  shell?: string;
  pathApi?: PlatformPath;
  rules?: PermissionRuleSet;
  /**
   * Enable the hard-deny list, which applies in every mode including bypass:
   * writes to credentials, dotfiles and system directories, plus catastrophic
   * commands. `true` uses the built-in list; an array adds extra path globs.
   */
  protectedPaths?: boolean | string[];
  /** Persistence for "always allow" answers. */
  store?: PermissionStore;
  /** Extra directories that may be read without asking (e.g. skills, data dir). */
  readRoots?: string[];
  /** In auto mode, approve builds/tests/file changes confined to the workspace. Default true. */
  autoApproveWorkspaceCommands?: boolean;
  /** In ask mode, let read-only shell commands inside the workspace run without asking. Default true. */
  askModeAllowsReadOnlyCommands?: boolean;
  /** In auto mode, approve `web_fetch` without asking. Default false. */
  autoApproveWebFetch?: boolean;
  /** In auto mode, approve `web_search` without asking. Default true. */
  autoApproveWebSearch?: boolean;
  /** In auto mode, approve `notify_me` (a message to the owner's own linked chats) without asking. Default true. */
  autoApproveNotify?: boolean;
  /**
   * Commands that print the inherited environment into the model's context (`env`, `printenv`, `set`, `export -p`,
   * `declare -p`, `ps e`) ask instead of running as read-only. Default false; the desktop app turns it on, since its
   * agent runs with the user's own environment (tokens included) and no sandbox.
   */
  envReadsAsk?: boolean;
  /**
   * Auto mode's per-kind policy (see {@link AutoCategory}); kinds left out keep {@link DEFAULT_AUTO_POLICY}, except
   * `workspace_commands`, `web_fetch`, `web_search` and `notify`, which fall back to the older `autoApprove*` options.
   * Deny rules, ask rules and protected paths still win over it.
   */
  autoPolicy?: AutoPolicy;
}

/**
 * Tools that create something which runs later without anyone watching (`schedule_task`): they always ask unless the
 * mode is bypass or an explicit allow rule covers them, and "always allow" is never suggested for them.
 */
export const ALWAYS_ASK_TOOLS: ReadonlySet<string> = new Set(['schedule_task']);

/**
 * Whether an "always allow" answer may save `candidate` for a call of `tool` whose suggested rule was `suggested`.
 * Only the suggested rule itself or a narrowing of it on the same tool is accepted: never a rule for another tool, a
 * tool glob (`*`, `mcp__*`), a bare rule that covers every call of the tool (unless that is exactly what was
 * suggested), or anything for a tool in {@link ALWAYS_ASK_TOOLS}. A call without a suggestion (dangerous ones) cannot
 * be always-allowed at all.
 */
export function alwaysAllowRule(tool: string, suggested: string | null, candidate: string | undefined): { ok: true; rule: string } | { ok: false; reason: string } {
  if (ALWAYS_ASK_TOOLS.has(tool)) return { ok: false, reason: `"always allow" is not offered for ${tool}` };
  if (!suggested) return { ok: false, reason: 'this call cannot be always-allowed (no rule was suggested for it)' };
  const wanted = (candidate ?? suggested).trim();
  if (wanted === suggested) return { ok: true, rule: suggested };
  let sug: PermissionRule;
  let cand: PermissionRule;
  try {
    sug = parseRule(suggested);
    cand = parseRule(wanted);
  } catch {
    return { ok: false, reason: `"${wanted}" is not a valid rule` };
  }
  if (/[*?]/.test(cand.tool) || cand.tool !== tool || sug.tool !== tool) return { ok: false, reason: `the rule must be for the tool ${tool} itself, without wildcards in the tool name` };
  if (cand.pattern === undefined) return { ok: false, reason: `a rule without a pattern would allow every ${tool} call; narrow the suggested rule ${suggested} instead` };
  if (!patternNarrows(sug.pattern, cand.pattern)) return { ok: false, reason: `"${wanted}" is not a narrowing of the suggested rule ${suggested}` };
  return { ok: true, rule: cand.source };
}

/** Does the candidate pattern match only what the suggested one (as `suggestRule` writes them) matches? */
function patternNarrows(suggested: string | undefined, candidate: string): boolean {
  if (suggested === undefined) return true;
  if (candidate === suggested) return true;
  const norm = (text: string) => text.trim().replace(/\s+/g, ' ');
  // Commands: `git status:*` narrows to `git status --short` or `git status --short:*`.
  if (suggested.endsWith(':*') && !suggested.includes('/**')) {
    const prefix = norm(suggested.slice(0, -2));
    const base = candidate.endsWith(':*') ? candidate.slice(0, -2) : candidate;
    if (/[*?]/.test(base)) return false;
    const c = norm(base);
    return c === prefix || c.startsWith(prefix + ' ');
  }
  // Paths: `src/**` (or `**`, or `/abs/dir/**`) narrows to anything inside that directory, without `..`.
  if (suggested === '**' || suggested.endsWith('/**')) {
    const posix = candidate.replace(/\\/g, '/');
    if (posix.split('/').includes('..')) return false;
    if (suggested === '**') return !posix.startsWith('/') && !/^[A-Za-z]:\//.test(posix) && !posix.startsWith('~');
    const dir = suggested.slice(0, -3);
    return posix === dir || posix.startsWith(dir + '/');
  }
  // Domains: `domain:example.com` narrows to the same host or a subdomain of it.
  if (suggested.startsWith('domain:')) {
    if (!candidate.startsWith('domain:')) return false;
    const host = suggested.slice(7).toLowerCase();
    const c = candidate.slice(7).toLowerCase();
    if (!/^[a-z0-9.-]+$/.test(c)) return false;
    return c === host || c.endsWith('.' + host);
  }
  return false;
}

/** What a tool call wants to do, in terms the engine understands. */
export interface PermissionQuery {
  tool: string;
  risk: Risk;
  /** Shell command (bash). */
  command?: string;
  /** Working directory for the command. */
  cwd?: string;
  /** Target path, absolute (file tools). */
  path?: string;
  /** Same path with symlinks resolved, if the caller could resolve it. */
  realPath?: string;
  url?: string;
  /** Free-form key for rule matching (e.g. `computer` action). */
  key?: string;
  /** Harness-internal tool with no outside effect (todo_write, skill, agent, ...). */
  internal?: boolean;
  /** Effect happens outside the environment (MCP servers). */
  external?: boolean;
}

export interface PermissionVerdict {
  behavior: 'allow' | 'ask' | 'deny';
  reason: string;
  dangerous: boolean;
  /** Rule that "always allow" would add; null when not offered. */
  suggestedRule: string | null;
  /** Rule that decided the outcome, if any. */
  matchedRule?: string;
  /**
   * An `ask` that came from Auto mode's defaults or policy, not from an ask rule, a tool that always asks or a
   * protected path: a host's automatic reviewer (`AgentConfig.permissionReviewer`) may decide it instead of a person.
   */
  reviewable?: boolean;
  /** The Auto policy kind that let the call run (or that it falls under), when there is one. */
  autoCategory?: AutoCategory;
  classification?: CommandClassification;
}

export class PermissionEngine {
  private mode: PermissionMode;
  readonly ctx: PathContext;
  private readonly shell: string;
  private readonly options: PermissionEngineOptions;
  /** Allow rules the host configured. */
  private allow: PermissionRule[];
  /** Allow rules saved from earlier "always allow" answers. */
  private savedAllow: PermissionRule[] = [];
  private deny: PermissionRule[];
  private ask: PermissionRule[];
  private sessionAllow: PermissionRule[] = [];
  private persistedLoaded = false;
  private readonly extraProtected: string[];
  private readonly listeners = new Set<(mode: PermissionMode) => void>();

  constructor(options: PermissionEngineOptions) {
    this.options = options;
    this.mode = options.mode ?? 'ask';
    this.ctx = makePathContext({
      cwd: options.cwd ?? options.workspaceRoots[0] ?? '/',
      workspaceRoots: options.workspaceRoots,
      home: options.home,
      os: options.os,
      pathApi: options.pathApi,
    });
    this.shell = options.shell ?? (this.ctx.os === 'windows' ? 'powershell' : 'bash');
    this.allow = tryParseRules(options.rules?.allow);
    this.deny = tryParseRules(options.rules?.deny);
    this.ask = tryParseRules(options.rules?.ask);
    this.extraProtected = Array.isArray(options.protectedPaths) ? options.protectedPaths : [];
  }

  /** Build an engine whose path rules match an environment's OS, home and cwd. */
  static async forEnvironment(env: Environment, options: Omit<PermissionEngineOptions, 'workspaceRoots' | 'os' | 'home' | 'pathApi' | 'shell'> & { workspaceRoots?: string[] }): Promise<PermissionEngine> {
    const info = await env.platform();
    const roots = options.workspaceRoots ?? [env.cwd];
    // Include canonical forms so symlinked workspace roots compare correctly.
    const real = await Promise.all(roots.map((r) => env.realpath(r).catch(() => r)));
    const engine = new PermissionEngine({
      ...options,
      workspaceRoots: [...new Set([...roots, ...real])],
      cwd: options.cwd ?? env.cwd,
      os: info.os === 'unknown' ? 'linux' : info.os,
      home: info.home,
      shell: info.shell,
      pathApi: env.path,
    });
    await engine.loadPersisted();
    return engine;
  }

  /** Load persisted rules from the store (idempotent). */
  async loadPersisted(): Promise<void> {
    if (this.persistedLoaded || !this.options.store) return;
    this.persistedLoaded = true;
    const rules = await this.options.store.load();
    this.savedAllow.push(...tryParseRules(rules.allow).filter((r) => !ALWAYS_ASK_TOOLS.has(r.tool)));
    this.deny.push(...tryParseRules(rules.deny));
    this.ask.push(...tryParseRules(rules.ask));
  }

  getMode(): PermissionMode {
    return this.mode;
  }

  setMode(mode: PermissionMode): void {
    if (mode === this.mode) return;
    this.mode = mode;
    for (const l of this.listeners) l(mode);
  }

  onModeChange(listener: (mode: PermissionMode) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get protectedPathsEnabled(): boolean {
    return !!this.options.protectedPaths;
  }

  rules(): { allow: string[]; deny: string[]; ask: string[]; session: string[] } {
    return {
      allow: [...this.allow, ...this.savedAllow].map((r) => r.source),
      deny: this.deny.map((r) => r.source),
      ask: this.ask.map((r) => r.source),
      session: this.sessionAllow.map((r) => r.source),
    };
  }

  /**
   * Remember an "always allow" decision. Throws on a malformed rule, a tool glob (`*`, `mcp__*`) and a rule for a tool
   * that always asks. Callers check the rule against the call first with {@link alwaysAllowRule}.
   */
  async addAllowRule(rule: string, scope: 'session' | 'persistent' = 'session'): Promise<void> {
    const parsed = parseRule(rule);
    if (/[*?]/.test(parsed.tool)) throw new Error(`"always allow" rules must name one tool, not a pattern (${parsed.tool})`);
    if (ALWAYS_ASK_TOOLS.has(parsed.tool)) throw new Error(`${parsed.tool} always asks; it cannot be always-allowed`);
    if (scope === 'persistent' && this.options.store) {
      if (!this.savedAllow.some((r) => r.source === parsed.source)) this.savedAllow.push(parsed);
      await this.options.store.addRule('allow', parsed.source);
    } else if (!this.sessionAllow.some((r) => r.source === parsed.source)) {
      this.sessionAllow.push(parsed);
    }
  }

  addDenyRule(rule: string): void {
    this.deny.push(parseRule(rule));
  }

  clearSessionRules(): void {
    this.sessionAllow = [];
  }

  /** Classify a shell command with this engine's path context. */
  classify(command: string, cwd?: string): CommandClassification {
    const ctx = cwd ? { ...this.ctx, cwd } : this.ctx;
    return this.shell === 'powershell' || this.shell === 'pwsh' ? classifyPowerShell(command, ctx) : classifyCommand(command, ctx, { dynamicReadsAsk: !!this.options.protectedPaths });
  }

  private facts(q: PermissionQuery): PathFacts | null {
    if (q.path === undefined) return null;
    const lexical = pathFacts(this.ctx, resolvePath(this.ctx, q.path, q.cwd ?? this.ctx.cwd));
    if (q.realPath === undefined || q.realPath === lexical.abs) return lexical;
    // A symlink may point somewhere else entirely: judge the more restrictive of the two.
    const real = pathFacts(this.ctx, q.realPath);
    return {
      abs: lexical.abs,
      inWorkspace: lexical.inWorkspace && real.inWorkspace,
      inTmp: lexical.inTmp && real.inTmp,
      secret: lexical.secret || real.secret,
      protectedWrite: lexical.protectedWrite || real.protectedWrite,
      device: lexical.device || real.device,
      harmlessDevice: lexical.harmlessDevice && real.harmlessDevice,
      why: real.why ?? lexical.why ?? (lexical.inWorkspace && !real.inWorkspace ? `symbolic link to ${real.abs}` : undefined),
    };
  }

  private inReadRoots(abs: string): boolean {
    return (this.options.readRoots ?? []).some((r) => {
      const rel = this.ctx.pathApi.relative(r, abs);
      return rel === '' || (!rel.startsWith('..') && !this.ctx.pathApi.isAbsolute(rel));
    });
  }

  /**
   * Decide whether a tool call may run. Pure and synchronous. `options.mode` checks as if the engine were in that
   * mode (a sub-agent profile capped below the parent's mode); rules and session approvals stay shared.
   */
  check(q: PermissionQuery, options: { mode?: PermissionMode } = {}): PermissionVerdict {
    const mode = options.mode ?? this.mode;
    const facts = this.facts(q);
    const cls = q.command !== undefined ? this.classify(q.command, q.cwd) : undefined;
    const subject: RuleSubject = {
      tool: q.tool,
      command: q.command,
      commandParts: cls ? cls.parsed.commands.filter((c) => c.name !== '').map((c) => c.text) : undefined,
      path: facts?.abs,
      url: q.url,
      key: q.key,
    };
    // A symlink's target is judged too: a deny or ask rule hits when either the written path or the real one matches.
    const realSubject: RuleSubject | null = facts && q.realPath !== undefined && q.realPath !== facts.abs ? { ...subject, path: q.realPath } : null;
    const restrictive = (r: PermissionRule): boolean => ruleMatches(r, subject, this.ctx, 'any') || (realSubject !== null && ruleMatches(r, realSubject, this.ctx, 'any'));
    const dangerous = cls ? cls.level === 'danger' || cls.level === 'catastrophic' : !!(facts && (q.risk === 'write' ? facts.protectedWrite : facts.secret));
    const base = { dangerous, classification: cls };
    const isWrite = q.risk === 'write';

    // 1. Hard-deny list (only when the host enabled protectedPaths). Applies in every mode.
    if (this.options.protectedPaths) {
      if (isWrite && facts && (facts.protectedWrite || this.matchesExtraProtected(facts.abs) || (realSubject?.path !== undefined && this.matchesExtraProtected(realSubject.path)))) {
        return { ...base, behavior: 'deny', dangerous: true, suggestedRule: null, reason: `Writing to ${facts.abs} is blocked: ${facts.why ?? 'protected path'}.` };
      }
      // Credentials outside the workspace (~/.ssh, ~/.aws, key files, another project's .env) are not read either: in
      // Don't ask mode nothing would stop an agent from reading a private key and sending it anywhere. A workspace's
      // own `.env` keeps the mode's usual answer.
      if (q.risk === 'read' && !q.external && facts && facts.secret && !facts.inWorkspace) {
        return { ...base, behavior: 'deny', dangerous: true, suggestedRule: null, reason: `Reading ${facts.abs} is blocked: ${facts.why ?? 'credentials'}.` };
      }
      if (cls) {
        if (cls.level === 'catastrophic') return { ...base, behavior: 'deny', dangerous: true, suggestedRule: null, reason: `Command blocked: ${cls.reason}.` };
        const hit = cls.writes.find((w) => pathFacts(this.ctx, w).protectedWrite || this.matchesExtraProtected(w));
        if (hit) return { ...base, behavior: 'deny', dangerous: true, suggestedRule: null, reason: `Command blocked: it writes to protected path ${hit}.` };
        const secret = cls.secretReads[0];
        if (secret) return { ...base, behavior: 'deny', dangerous: true, suggestedRule: null, reason: `Command blocked: it reads credentials at ${secret}.` };
      }
    }

    // 2. Deny rules.
    const denied = this.deny.find(restrictive);
    if (denied) return { ...base, behavior: 'deny', suggestedRule: null, matchedRule: denied.source, reason: `Blocked by rule ${denied.source}.` };

    // 2b. Plan mode: read-only. Anything that could change something is refused, whatever the allow rules say.
    if (this.mode === 'plan') {
      const refusal = this.planRefusal(q, cls);
      if (refusal) return { ...base, behavior: 'deny', suggestedRule: null, reason: refusal };
    }

    // 3. Bypass.
    if (mode === 'bypass') return { ...base, behavior: 'allow', suggestedRule: null, reason: 'bypass mode' };

    const suggestedRule = dangerous || ALWAYS_ASK_TOOLS.has(q.tool) ? null : this.suggestRule(q, facts, cls);

    // 4. Ask rules.
    const asked = this.ask.find(restrictive);
    if (asked) return { ...base, behavior: 'ask', suggestedRule, matchedRule: asked.source, reason: `Rule ${asked.source} requires approval.` };

    // 4b. Tools that always ask: only a rule the host configured lets them through, never a saved "always allow".
    const alwaysAsk = ALWAYS_ASK_TOOLS.has(q.tool);

    // 5. Allow rules (configured, persisted and session).
    const allowRules = alwaysAsk ? this.allow : [...this.allow, ...this.savedAllow, ...this.sessionAllow];
    if (cls) {
      const allowed = this.commandAllowedByRules(q, cls, allowRules);
      if (allowed) return { ...base, behavior: 'allow', suggestedRule: null, matchedRule: allowed, reason: `Allowed by rule ${allowed}.` };
    } else {
      const allowed = allowRules.find((r) => ruleMatches(r, subject, this.ctx, 'all'));
      if (allowed) return { ...base, behavior: 'allow', suggestedRule: null, matchedRule: allowed.source, reason: `Allowed by rule ${allowed.source}.` };
    }

    // 6. Mode defaults.
    const auto = mode === 'auto';
    const ask = (reason: string, autoCategory?: AutoCategory): PermissionVerdict => ({ ...base, behavior: 'ask', suggestedRule, reason, ...(auto ? { reviewable: true } : {}), ...(autoCategory ? { autoCategory } : {}) });
    const allow = (reason: string, autoCategory?: AutoCategory): PermissionVerdict => ({ ...base, behavior: 'allow', suggestedRule: null, reason, ...(autoCategory ? { autoCategory } : {}) });
    /** Allowed by an Auto policy kind that differs from the built-in default: say so in the reason. */
    const byPolicy = (category: AutoCategory, what: string) => allow(DEFAULT_AUTO_POLICY[category] === 'allow' ? what : `${what} (allowed by your Auto mode settings)`, category);
    // Harness-internal tools have no effect outside the harness. Their writes (the `memory` tool's write, update and
    // delete) follow the mode like any other change: they ask in ask mode and run in auto.
    if (q.internal) {
      // Global memory goes into the system prompt of every later session of this owner, in every project: text an
      // agent read (a cloned repository, a web page) must not plant standing instructions there unasked (SEC-26).
      if (isWrite && q.tool === 'memory' && q.key === 'global') return { ...ask('Changes global memory, which every later session reads.'), reviewable: false };
      if (isWrite && mode !== 'auto') return ask('Changes saved data (memory).');
      return allow('harness-internal tool');
    }

    if (alwaysAsk) return { ...ask('Creates a scheduled task: an agent will run it later by itself, without you watching.'), reviewable: false };

    switch (q.risk) {
      case 'read': {
        if (q.external) return mode === 'auto' ? allow('read-only external tool') : ask('Calls an external (MCP) tool.');
        if (!facts) return allow('read-only');
        if (facts.secret) return ask(`Reads ${facts.abs} (${facts.why}).`);
        if (facts.inWorkspace || facts.inTmp || facts.harmlessDevice || this.inReadRoots(facts.abs)) return allow('read inside the workspace');
        if (auto && this.autoAllows('read_outside')) return byPolicy('read_outside', 'read outside the workspace');
        return ask(`Reads ${facts.abs}, which is outside the workspace.`, 'read_outside');
      }
      case 'write': {
        if (q.external) {
          if (auto && this.autoAllows('mcp_write')) return byPolicy('mcp_write', 'external (MCP) tool');
          return ask('Calls an external (MCP) tool that may change data.', 'mcp_write');
        }
        if (mode === 'ask') return ask(facts ? `Writes ${facts.abs}.` : 'Changes files.');
        if (!facts) return ask('Changes files.');
        if (facts.protectedWrite) return { ...ask(`Writes ${facts.abs} (${facts.why}).`), reviewable: false };
        if (facts.inWorkspace) {
          if (this.autoAllows('edit_workspace')) return allow('edit inside the workspace', 'edit_workspace');
          return ask(`Writes ${facts.abs}. Your Auto mode settings ask before file edits.`, 'edit_workspace');
        }
        if (auto && this.autoAllows('write_outside')) return byPolicy('write_outside', 'write outside the workspace');
        return ask(`Writes ${facts.abs}, which is outside the workspace.`, 'write_outside');
      }
      case 'exec': {
        if (!cls) {
          if (q.external && auto && this.autoAllows('mcp_write')) return byPolicy('mcp_write', 'external (MCP) tool');
          return ask(q.external ? 'Calls an external (MCP) tool.' : 'Runs a command.', q.external ? 'mcp_write' : undefined);
        }
        if (cls.level === 'safe') {
          if (cls.readsEnvironment && this.options.envReadsAsk) return { ...ask('Prints the environment variables (they may hold tokens) into the conversation.'), reviewable: false };
          if (mode === 'auto' || this.options.askModeAllowsReadOnlyCommands !== false) return allow('read-only command');
          return ask('Runs a command.');
        }
        if (cls.level === 'workspace') {
          if (auto && this.autoAllows('workspace_commands')) return allow('command confined to the workspace', 'workspace_commands');
          return ask(`Runs a command: ${cls.reason}.`, 'workspace_commands');
        }
        if (auto) {
          const covered = this.policyCoversCommand(cls);
          if (covered) {
            const named = covered.filter((c) => DEFAULT_AUTO_POLICY[c] !== 'allow');
            return allow(`${cls.reason} (allowed by your Auto mode settings${named.length ? `: ${named.join(', ')}` : ''})`, named[0] ?? covered[0]);
          }
        }
        const tag = cls.findings.find((f) => f.level === cls.level && f.tag)?.tag;
        const verdict = ask(cls.level === 'ask' ? `Needs approval: ${cls.reason}.` : `Dangerous: ${cls.reason}.`, tag);
        return cls.level === 'catastrophic' ? { ...verdict, reviewable: false } : verdict;
      }
      case 'network': {
        if (auto) {
          if (q.tool === 'web_search' && this.autoAllows('web_search')) return allow('web search', 'web_search');
          if (q.tool === 'web_fetch' && this.autoAllows('web_fetch')) return allow('web fetch', 'web_fetch');
          if (q.tool === 'notify_me' && this.autoAllows('notify')) return allow('message to your own chats', 'notify');
        }
        if (q.tool === 'notify_me') return ask('Sends you a message on your linked chat apps.', 'notify');
        return ask(q.url ? `Fetches ${q.url}.` : 'Uses the network.', q.tool === 'web_fetch' ? 'web_fetch' : q.tool === 'web_search' ? 'web_search' : undefined);
      }
      case 'computer':
        if (auto && this.autoAllows('computer')) return byPolicy('computer', 'computer control');
        return ask('Controls the mouse and keyboard.', 'computer');
    }
  }

  /**
   * Why plan mode refuses a call, or null when it may go on (and is then judged like ask mode). Reads, read-only
   * commands, network lookups and harness-internal tools stay; writes, other commands, computer control and external
   * (MCP) tools that may change data are refused.
   */
  private planRefusal(q: PermissionQuery, cls: CommandClassification | undefined): string | null {
    const tail = 'Plan mode is read-only: finish investigating, then present your plan with exit_plan.';
    switch (q.risk) {
      case 'read':
      case 'network':
        return null;
      case 'write':
        return q.internal ? `This changes saved data. ${tail}` : `Changing files is not allowed. ${tail}`;
      case 'exec':
        if (cls && cls.level === 'safe' && !q.external) return null;
        // kill_bash: stopping the agent's own (read-only) background command changes nothing.
        if (q.internal && !q.external && q.command === undefined) return null;
        return `Only read-only commands may run. ${tail}`;
      case 'computer':
        return `Controlling the mouse and keyboard is not allowed. ${tail}`;
    }
  }

  /** Auto mode's answer for one kind of action. */
  autoAllows(category: AutoCategory): boolean {
    const set = this.options.autoPolicy?.[category];
    if (set) return set === 'allow';
    switch (category) {
      case 'workspace_commands':
        return this.options.autoApproveWorkspaceCommands !== false;
      case 'web_fetch':
        return !!this.options.autoApproveWebFetch;
      case 'web_search':
        return this.options.autoApproveWebSearch !== false;
      case 'notify':
        return this.options.autoApproveNotify !== false;
      default:
        return DEFAULT_AUTO_POLICY[category] === 'allow';
    }
  }

  /**
   * In Auto mode, may a command the classifier would ask about run under the policy? Every finding above `safe` must
   * be covered: workspace-level ones by `workspace_commands`, ask-level ones by their tag, danger-level ones only by a
   * liftable tag. Returns the kinds that cover it, or null.
   */
  private policyCoversCommand(cls: CommandClassification): AutoCategory[] | null {
    if (cls.level === 'catastrophic' || cls.parsed.unparseable) return null;
    const used = new Set<AutoCategory>();
    for (const f of cls.findings) {
      if (f.level === 'safe') continue;
      if (f.level === 'workspace') {
        if (!this.autoAllows('workspace_commands')) return null;
        used.add('workspace_commands');
        continue;
      }
      if (!f.tag || f.level === 'catastrophic') return null;
      if (f.level === 'danger' && !LIFTABLE_DANGER.has(f.tag)) return null;
      if (!this.autoAllows(f.tag)) return null;
      used.add(f.tag);
    }
    return [...used];
  }

  private matchesExtraProtected(abs: string): boolean {
    if (this.extraProtected.length === 0) return false;
    const fake: PermissionRule[] = this.extraProtected.map((p) => ({ source: p, tool: '*', pattern: p }));
    return fake.some((r) => ruleMatches(r, { tool: 'x', path: abs }, this.ctx, 'any'));
  }

  /**
   * A compound command is allowed by rules when every part is either covered
   * by an allow rule or is read-only, at least one part is covered by a rule,
   * and nothing in it (redirects, substitutions) goes beyond the workspace.
   */
  private commandAllowedByRules(q: PermissionQuery, cls: CommandClassification, rules: PermissionRule[]): string | null {
    const bashRules = rules.filter((r) => r.tool === q.tool || r.tool === '*' || /[*?]/.test(r.tool));
    if (bashRules.length === 0) return null;
    const whole = bashRules.find((r) => r.pattern === undefined && ruleMatches(r, { tool: q.tool, command: q.command }, this.ctx, 'all'));
    if (whole) return whole.source;
    if (cls.parsed.unparseable) return null;
    const parts = cls.parsed.commands.filter((c) => c.name !== '');
    if (parts.length === 0) return null;
    let matched: string | null = null;
    for (const part of parts) {
      const rule = hasDangerousAssignment(part) ? undefined : bashRules.find((r) => ruleMatches(r, { tool: q.tool, command: part.text, commandParts: [part.text] }, this.ctx, 'all'));
      if (rule) {
        matched ??= rule.source;
        continue;
      }
      const findings = cls.findings.filter((f) => f.command === part.text);
      const readOnly = findings.length > 0 && findings.every((f) => f.level === 'safe');
      if (!readOnly) return null;
    }
    if (!matched) return null;
    // Redirect targets and other findings not tied to a covered part must stay within the workspace.
    for (const f of cls.findings) {
      if (f.level === 'safe' || f.level === 'workspace') continue;
      const coveredPart = parts.find((p) => p.text === f.command);
      const covered = coveredPart && bashRules.some((r) => ruleMatches(r, { tool: q.tool, command: coveredPart.text, commandParts: [coveredPart.text] }, this.ctx, 'all'));
      const isRedirect = /^redirects /.test(f.reason);
      if (!covered || isRedirect) return null;
    }
    return matched;
  }

  private suggestRule(q: PermissionQuery, facts: PathFacts | null, cls?: CommandClassification): string | null {
    if (cls && q.command !== undefined) {
      const parts = cls.parsed.commands.filter((c) => c.name !== '');
      if (cls.parsed.unparseable || parts.length !== 1 || parts[0]!.depth !== 0) return null;
      const part = parts[0]!;
      if (part.dynamicName || hasDangerousAssignment(part)) return null;
      const words = [part.name];
      const second = part.args[0];
      const multi = /^(git|npm|pnpm|yarn|bun|cargo|go|docker|kubectl|pip|pip3|make|dotnet|gh|apt|apt-get|brew|systemctl|python|python3|node|uv|poetry)$/.test(part.name);
      if (multi && second && /^[a-z][\w:-]*$/i.test(second)) {
        words.push(second);
        const third = part.args[1];
        if (/^(npm|pnpm|yarn|bun)$/.test(part.name) && /^run(-script)?$/.test(second) && third && /^[\w:.-]+$/.test(third)) words.push(third);
      }
      return `${q.tool}(${words.join(' ')}:*)`;
    }
    if (facts) {
      const P = this.ctx.pathApi;
      const root = this.ctx.workspaceRoots.find((r) => {
        const rel = P.relative(r, facts.abs);
        return rel === '' || (!rel.startsWith('..') && !P.isAbsolute(rel));
      });
      if (root) {
        const relDir = P.dirname(P.relative(root, facts.abs)).replace(/\\/g, '/');
        return `${q.tool}(${relDir === '.' ? '**' : relDir + '/**'})`;
      }
      return `${q.tool}(${P.dirname(facts.abs).replace(/\\/g, '/')}/**)`;
    }
    if (q.url) {
      try {
        return `${q.tool}(domain:${new URL(q.url).hostname})`;
      } catch {
        return null;
      }
    }
    if (q.key) return `${q.tool}(${q.key})`;
    return q.tool;
  }
}
