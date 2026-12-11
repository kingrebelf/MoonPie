/**
 * The settings file: schema, defaults and migrations. Pure (no Node, no Electron) so it can be unit-tested.
 *
 * settings.json is versioned. `migrateSettings` takes whatever is on disk (any older version, a partly written
 * file, or nothing) and returns a valid current `Settings`; unknown or malformed parts fall back to defaults
 * instead of failing, so a bad edit never locks the user out of the app.
 */
import { z } from 'zod';
import { DEFAULT_SAMPLING, MAX_INSTRUCTIONS, SAMPLING_LIMITS, cleanSamplingOverride } from './agent-prefs.js';
import { AgentProfileSchema, AGENT_PROFILE_LIMITS, type AgentProfile } from '@moonpie/shared';
import { PermissionModeSchema, RuleSetSchema } from './api.js';
import { MAX_FLEET_CONCURRENCY, SETTINGS_VERSION, type Settings } from './types.js';
import { ContainerImageSchema, defaultContainerSettings } from './container.js';
import { checkUpdateUrl, isDerivedFeed } from './updates.js';
import { agentTuningSchema, defaultAgentTuning } from './agent-tuning.js';
import { autoModeSchema, defaultAutoMode } from './auto-mode.js';
import { DEFAULT_DESKTOP_SETTINGS } from './desktop-extras.js';

const ServerProfileSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  url: z.string().min(1),
  keyTail: z.string().nullable().default(null),
  hasKey: z.boolean().default(false),
  scopes: z.array(z.string()).default([]),
  lastOkAt: z.number().nullable().default(null),
  updateUrl: z.string().nullable().catch(null).default(null),
});

const SshHostSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535).default(22),
  username: z.string().min(1),
  auth: z.enum(['key', 'agent', 'password']).default('agent'),
  keyPath: z.string().nullable().default(null),
  hasSecret: z.boolean().default(false),
  jumpHostId: z.string().nullable().default(null),
  keepaliveSec: z.number().int().min(0).default(15),
  defaultCwd: z.string().nullable().default(null),
});

const McpServerSchema = z.object({
  name: z.string().min(1),
  transport: z.enum(['stdio', 'http']),
  command: z.string().nullable().default(null),
  args: z.array(z.string()).default([]),
  cwd: z.string().nullable().default(null),
  url: z.string().nullable().default(null),
  enabled: z.boolean().default(true),
  envKeys: z.array(z.string()).default([]),
  headerKeys: z.array(z.string()).default([]),
});

export const DEFAULT_PANIC_HOTKEY = 'Control+Alt+Escape';
/** macOS: Cmd+Option+Esc is the system's Force Quit window, so the panic hotkey there is Cmd+Shift+Esc. */
export const MAC_PANIC_HOTKEY = 'Command+Shift+Escape';

function currentPlatform(): string {
  if (typeof process !== 'undefined' && typeof process.platform === 'string') return process.platform;
  const bridge = typeof window !== 'undefined' ? (window as unknown as { moonpie?: { platform?: string } }).moonpie : undefined;
  return bridge?.platform ?? 'linux';
}

export function defaultPanicHotkey(platform: string = currentPlatform()): string {
  return platform === 'darwin' ? MAC_PANIC_HOTKEY : DEFAULT_PANIC_HOTKEY;
}

export function defaultSettings(): Settings {
  return {
    version: SETTINGS_VERSION,
    onboarded: false,
    activeServerId: null,
    servers: [],
    defaults: { model: 'qwen4-35b-a3b', permissionMode: 'ask', contextWindow: 32768, maxTurns: 0 },
    sampling: { ...DEFAULT_SAMPLING },
    models: {},
    instructions: { global: '', workspaces: {} },
    appearance: { theme: null, bg: null },
    tools: { disabled: [] },
    shell: { path: null },
    memory: { auto: true, syncServerId: null, syncAuto: false, saveBeforeCompaction: true, sessionRecall: true },
    skills: { disabled: [] },
    mcp: { servers: [], disabledTools: [] },
    permissions: { protectedPaths: { enabled: true, extra: [] }, workspaces: {}, autoApproveWebFetch: false, auto: defaultAutoMode() },
    ssh: { hosts: [] },
    container: defaultContainerSettings(),
    recentFolders: [],
    browser: { showWindow: false, autoSubmit: false },
    computer: { confirmInAsk: true, maxWidth: 1280, maxHeight: 800, panicHotkey: defaultPanicHotkey(), displayId: null },
    updates: { source: 'auto', channel: 'stable', autoDownload: true },
    notifications: { approval: true, finished: true, chats: true, serverAlerts: true },
    fleet: { defaultConcurrency: 4 },
    security: { allowWeakSecretStorage: false },
    swarm: { mode: 'off', maxParallel: 0, maxGpus: null, isolation: 'locks', budget: { maxAgents: 16, maxTokens: 4_000_000, maxMinutes: 60 }, orchestratorModel: null, workerModel: null },
    agentTuning: defaultAgentTuning(),
    desktop: { ...DEFAULT_DESKTOP_SETTINGS },
    agentProfiles: { builtins: true, custom: [] },
  };
}

/** Custom sub-agent profiles: a broken entry is dropped on its own, and a repeated name keeps the last one. */
const StoredProfilesSchema = z.array(z.unknown()).catch([]).transform((list) => {
  const byName = new Map<string, AgentProfile>();
  for (const raw of list) {
    const parsed = AgentProfileSchema.safeParse(raw);
    if (parsed.success) byName.set(parsed.data.name, parsed.data);
  }
  return [...byName.values()].slice(0, AGENT_PROFILE_LIMITS.maxProfiles);
});

const d = defaultSettings();
const HEX = /^#[0-9a-fA-F]{6}$/;

/** A sampler number in settings.json: out of range or the wrong type reads as "not set". */
function storedNumber(field: keyof typeof SAMPLING_LIMITS) {
  const l = SAMPLING_LIMITS[field];
  const n = z.number().min(l.min).max(l.max);
  return (l.int ? n.int() : n).nullable().catch(null);
}

/** Each section falls back to its default when it does not parse, independently of the others. */
function section<S extends z.ZodType>(schema: S, fallback: z.output<S>) {
  return schema.catch(fallback).default(fallback as never);
}

export const SettingsSchema = z.object({
  version: z.literal(SETTINGS_VERSION).catch(SETTINGS_VERSION),
  onboarded: z.boolean().catch(false),
  activeServerId: z.string().nullable().catch(null),
  servers: z.array(ServerProfileSchema).catch([]),
  defaults: section(
    z.object({
      model: z.string().min(1).catch(d.defaults.model),
      permissionMode: PermissionModeSchema.catch(d.defaults.permissionMode),
      contextWindow: z.number().int().min(2048).max(2_000_000).catch(d.defaults.contextWindow),
      // 0 = no limit.
      maxTurns: z.number().int().min(0).max(100_000).catch(d.defaults.maxTurns),
    }),
    d.defaults,
  ),
  sampling: section(
    z.object({
      temperature: storedNumber('temperature'),
      topP: storedNumber('topP'),
      topK: z.number().int().min(0).nullable().catch(null),
      minP: storedNumber('minP'),
      maxTokens: z.number().int().min(16).nullable().catch(null),
      repeatPenalty: storedNumber('repeatPenalty'),
      presencePenalty: storedNumber('presencePenalty'),
      frequencyPenalty: storedNumber('frequencyPenalty'),
      seed: storedNumber('seed'),
      thinking: z.enum(['default', 'on', 'off']).catch('default'),
    }),
    d.sampling,
  ),
  models: z
    .record(
      z.string(),
      z.object({
        contextWindow: z.number().int().optional(),
        /** What the server last said about this model's context; `contextWindow` (set by hand) wins over it. */
        serverContextWindow: z.number().int().optional(),
        vision: z.boolean().nullable().optional(),
        // A bad value drops only that value; an empty layer is not kept.
        sampling: z.unknown().transform((v) => cleanSamplingOverride(v)).transform((v) => (Object.keys(v).length ? v : undefined)).optional(),
      }),
    )
    .catch({}),
  instructions: section(
    z.object({
      global: z.string().transform((t) => t.slice(0, MAX_INSTRUCTIONS)).catch(''),
      // Too long is cut, not dropped; a workspace without text is not kept.
      workspaces: z
        .record(z.string(), z.string().transform((t) => t.slice(0, MAX_INSTRUCTIONS)))
        .transform((r) => Object.fromEntries(Object.entries(r).filter(([, t]) => t.trim() !== '')))
        .catch({}),
    }),
    d.instructions,
  ),
  appearance: section(
    z.object({
      theme: z.record(z.string(), z.unknown()).nullable().catch(null),
      bg: z.object({ dark: z.string().regex(HEX), light: z.string().regex(HEX) }).nullable().catch(null),
    }),
    d.appearance,
  ),
  tools: section(z.object({ disabled: z.array(z.string()).catch([]) }), d.tools),
  shell: section(z.object({ path: z.string().nullable().catch(null) }), d.shell),
  memory: section(
    z.object({
      auto: z.boolean().catch(true),
      syncServerId: z.string().nullable().catch(null).default(null),
      syncAuto: z.boolean().catch(false).default(false),
      saveBeforeCompaction: z.boolean().catch(true).default(true),
      sessionRecall: z.boolean().catch(true).default(true),
    }),
    d.memory,
  ),
  skills: section(z.object({ disabled: z.array(z.string()).catch([]) }), d.skills),
  mcp: section(z.object({ servers: z.array(McpServerSchema).catch([]), disabledTools: z.array(z.string()).catch([]) }), d.mcp),
  permissions: section(
    z.object({
      protectedPaths: z.object({ enabled: z.boolean(), extra: z.array(z.string()) }).catch(d.permissions.protectedPaths),
      workspaces: z.record(z.string(), RuleSetSchema).catch({}),
      autoApproveWebFetch: z.boolean().catch(false),
      auto: autoModeSchema().catch(defaultAutoMode()).default(defaultAutoMode()),
    }),
    d.permissions,
  ),
  ssh: section(z.object({ hosts: z.array(SshHostSchema).catch([]) }), d.ssh),
  container: section(
    z.object({
      runtime: z.enum(['auto', 'docker', 'podman']).catch(d.container.runtime),
      defaultImage: ContainerImageSchema.catch(d.container.defaultImage),
      defaultNetwork: z.boolean().catch(d.container.defaultNetwork),
      stopOnQuit: z.boolean().catch(d.container.stopOnQuit),
    }),
    d.container,
  ),
  recentFolders: z.array(z.string()).catch([]),
  computer: section(
    z.object({
      confirmInAsk: z.boolean().catch(true),
      maxWidth: z.number().int().min(640).max(3840).catch(1280),
      maxHeight: z.number().int().min(480).max(2160).catch(800),
      panicHotkey: z.string().min(1).catch(() => defaultPanicHotkey()),
      displayId: z.string().min(1).max(64).nullable().catch(null).default(null),
    }),
    d.computer,
  ),
  browser: section(z.object({ showWindow: z.boolean().catch(false), autoSubmit: z.boolean().catch(false) }), d.browser),
  updates: section(
    z.object({
      source: z.enum(['auto', 'server', 'github', 'off']).catch(d.updates.source),
      channel: z.enum(['stable', 'prerelease']).catch(d.updates.channel),
      autoDownload: z.boolean().catch(d.updates.autoDownload),
      skipVersion: z.string().max(64).regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/).nullable().optional().catch(undefined),
    }),
    d.updates,
  ),
  notifications: section(z.object({ approval: z.boolean().catch(true), finished: z.boolean().catch(true), chats: z.boolean().catch(true), serverAlerts: z.boolean().catch(true) }), d.notifications),
  fleet: section(z.object({ defaultConcurrency: z.number().int().min(1).max(MAX_FLEET_CONCURRENCY).catch(4) }), d.fleet),
  security: section(z.object({ allowWeakSecretStorage: z.boolean().catch(false) }), d.security),
  swarm: section(
    z.object({
      mode: z.enum(['off', 'auto', 'always']).catch(d.swarm.mode),
      maxParallel: z.number().int().min(0).max(64).catch(d.swarm.maxParallel),
      maxGpus: z.number().int().min(1).max(16).nullable().catch(null),
      isolation: z.enum(['locks', 'worktrees']).catch(d.swarm.isolation),
      budget: z
        .object({
          maxAgents: z.number().int().min(2).max(64).catch(d.swarm.budget.maxAgents),
          maxTokens: z.number().int().min(10_000).max(100_000_000).catch(d.swarm.budget.maxTokens),
          maxMinutes: z.number().int().min(1).max(24 * 60).catch(d.swarm.budget.maxMinutes),
        })
        .catch(d.swarm.budget),
      orchestratorModel: z.string().min(1).nullable().catch(null),
      workerModel: z.string().min(1).nullable().catch(null),
    }),
    d.swarm,
  ),
  agentTuning: section(agentTuningSchema(), d.agentTuning),
  desktop: section(
    z.object({
      openAtLogin: z.boolean().catch(d.desktop.openAtLogin),
      startHidden: z.boolean().catch(d.desktop.startHidden),
      keepAwake: z.enum(['off', 'runs', 'runs-and-schedules']).catch(d.desktop.keepAwake),
      quickAskHotkey: z.string().min(3).max(64).nullable().catch(null),
      quickAskFolder: z.string().min(1).max(1024).nullable().catch(null),
    }),
    d.desktop,
  ),
  agentProfiles: section(z.object({ builtins: z.boolean().catch(true), custom: StoredProfilesSchema }), d.agentProfiles),
});

type Raw = Record<string, unknown>;
const isObject = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * Version 1 (first internal builds) knew one server and kept everything flat:
 * `{ version: 1, serverUrl, keyTail, model, permissionMode, theme, recentFolders, sshHosts, mcpServers, onboarded }`.
 * Version 2 has server profiles and grouped sections. The API key of a v1 install lives in the secret store under
 * `server:default`, so the migrated profile keeps the id `default`.
 */
function v1ToV2(v1: Raw): Raw {
  const servers: Raw[] = [];
  if (typeof v1.serverUrl === 'string' && v1.serverUrl.trim()) {
    servers.push({
      id: 'default',
      name: 'Moon-Pie server',
      url: v1.serverUrl.trim().replace(/\/+$/, '').replace(/\/v1$/, ''),
      keyTail: typeof v1.keyTail === 'string' ? v1.keyTail : null,
      hasKey: typeof v1.keyTail === 'string' && v1.keyTail !== '',
      scopes: [],
      lastOkAt: null,
    });
  }
  const mode = v1.permissionMode === 'dont-ask' || v1.permissionMode === 'never' ? 'bypass' : v1.permissionMode;
  return {
    version: 2,
    onboarded: v1.onboarded === true && servers.length > 0,
    activeServerId: servers.length ? 'default' : null,
    servers,
    defaults: { model: v1.model, permissionMode: mode, contextWindow: v1.contextWindow, maxTurns: v1.maxTurns },
    appearance: { theme: v1.theme, accent: 'violet', reducedMotion: v1.reducedMotion === true ? 'on' : 'system' },
    recentFolders: v1.recentFolders,
    ssh: { hosts: Array.isArray(v1.sshHosts) ? v1.sshHosts.filter(isObject).map((h) => ({ jumpHostId: null, hasSecret: false, ...h })) : [] },
    mcp: { servers: v1.mcpServers, disabledTools: [] },
  };
}

/** Accent colours of version 2 and the built-in palette that is closest to each. */
export const ACCENT_TO_PALETTE: Record<string, string> = { violet: 'moonpie', gold: 'salted-caramel', mint: 'mint-chip', rose: 'strawberry', ice: 'ocean' };

/**
 * Version 2 kept `appearance: { theme, accent, reducedMotion }`. Version 3 stores the theme choice of the shared
 * design system (mode x palette + options). The old fields map onto it; `updated_at` is set so the migrated choice
 * counts as made by the user and is not overwritten by an untouched default.
 */
function v2ToV3(v2: Raw): Raw {
  const old = isObject(v2.appearance) ? v2.appearance : {};
  if ('bg' in old || (isObject(old.theme) && 'mode' in old.theme)) return { ...v2, version: 3 };
  const mode = old.theme === 'light' || old.theme === 'system' ? old.theme : 'dark';
  const palette = ACCENT_TO_PALETTE[String(old.accent)] ?? 'moonpie';
  const motion = old.reducedMotion === 'on' ? 'reduced' : old.reducedMotion === 'off' ? 'full' : 'system';
  const untouched = mode === 'dark' && palette === 'moonpie' && motion === 'system';
  return {
    ...v2,
    version: 3,
    appearance: {
      theme: untouched ? null : { v: 1, mode, palette, background: 'full', motion, density: 'comfortable', radius: 'soft', fontScale: 100, custom: [], updated_at: 1 },
      bg: null,
    },
  };
}

/**
 * Version 3 had `updates: { enabled, url }`, off by default: nobody chose "off", it was the only default. Version 4
 * checks for updates by default (`source: 'auto'`: the server's downloads, then GitHub Releases). A custom update
 * address is kept and still replaces the server feed.
 */
function v3ToV4(v3: Raw): Raw {
  const old = isObject(v3.updates) ? v3.updates : {};
  const url = typeof old.url === 'string' && old.url.trim() ? old.url.trim() : null;
  const servers = Array.isArray(v3.servers) ? v3.servers.filter(isObject).map((s) => ({ ...s, updateUrl: null as string | null })) : v3.servers;
  // The old free-text address becomes the active profile's custom address, but only when it differs from the one
  // that follows from the server (and is an address the new check accepts).
  if (url && Array.isArray(servers)) {
    const active = servers.find((s) => s.id === v3.activeServerId) ?? servers[0];
    if (active && typeof active.url === 'string' && !isDerivedFeed(url, active.url) && checkUpdateUrl(url) === null) active.updateUrl = url;
  }
  return { ...v3, version: 4, servers, updates: { source: 'auto', channel: 'stable', autoDownload: true } };
}

const MIGRATIONS: Record<number, (raw: Raw) => Raw> = { 1: v1ToV2, 2: v2ToV3, 3: v3ToV4 };

export interface MigrationResult {
  settings: Settings;
  /** Version found on disk; null for a missing or unreadable file. */
  from: number | null;
  migrated: boolean;
  /** The file was newer than this build understands; it was read as far as possible. */
  downgraded: boolean;
}

export function migrateSettings(input: unknown): MigrationResult {
  if (!isObject(input)) return { settings: defaultSettings(), from: null, migrated: false, downgraded: false };
  let raw: Raw = input;
  const found = typeof raw.version === 'number' && Number.isInteger(raw.version) ? raw.version : 1;
  let version = found;
  while (version < SETTINGS_VERSION) {
    const step = MIGRATIONS[version];
    if (!step) break;
    raw = step(raw);
    version++;
  }
  const settings = SettingsSchema.parse({ ...raw, version: SETTINGS_VERSION }) as Settings;
  // Referential integrity: the active server must exist; a jump host must exist and not be the host itself.
  if (!settings.servers.some((s) => s.id === settings.activeServerId)) settings.activeServerId = settings.servers[0]?.id ?? null;
  const hostIds = new Set(settings.ssh.hosts.map((h) => h.id));
  for (const h of settings.ssh.hosts) if (h.jumpHostId && (!hostIds.has(h.jumpHostId) || h.jumpHostId === h.id)) h.jumpHostId = null;
  settings.recentFolders = [...new Set(settings.recentFolders)].slice(0, 12);
  return { settings, from: found, migrated: found !== SETTINGS_VERSION, downgraded: found > SETTINGS_VERSION };
}

/** Merge a validated patch into settings (one level deep per section; arrays and records are replaced). */
export function applySettingsPatch(current: Settings, patch: Record<string, unknown>): Settings {
  const next: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const existing = (current as unknown as Record<string, unknown>)[key];
    next[key] = isObject(value) && isObject(existing) && key !== 'models' ? { ...existing, ...value } : value;
  }
  return SettingsSchema.parse(next) as Settings;
}

export function normalizeServerUrl(input: string): string {
  let url = input.trim();
  if (!/^https?:\/\//i.test(url)) url = `${/^(localhost|127\.|\[::1\]|10\.|192\.168\.)/.test(url) ? 'http' : 'https'}://${url}`;
  const u = new URL(url);
  let path = u.pathname.replace(/\/+$/, '');
  if (path.endsWith('/v1')) path = path.slice(0, -3);
  return `${u.protocol}//${u.host}${path}`;
}
