/**
 * The settings help registry: one entry per setting, keyed by config path, plus `ui.*` entries for controls that are
 * drawn by hand (API key scopes, permission modes, backup options, ...). The web settings forms, the desktop app, the
 * installer and docs/SECURITY.md all read it, so the same words appear everywhere.
 *
 * Adding a setting: add its entry to the file of its area under `settings/` (or a new file, listed below). The
 * coverage test (apps/server/test/unit/settings-help.test.ts) fails, naming the path, while a setting has none.
 */
import type { HelpTable, RiskyWhen, SectionHelp, SettingHelp } from './types.js';
import { AGENTS_HELP, AGENTS_SECTIONS, AGENTS_UI_HELP } from './settings/agents.js';
import { GENERATORS_HELP, GENERATORS_SECTIONS } from './settings/generators.js';
import { EXPLORE_WORKFLOWS_HELP } from './settings/explore-workflows.js';
import { CAST_SHOWRUNNER_HELP } from './settings/cast-showrunner.js';
import { MODELS_HELP, MODELS_SECTIONS } from './settings/models.js';
import { MONITOR_HELP } from './settings/monitor.js';
import { NETWORK_HELP, NETWORK_SECTIONS, NETWORK_UI_HELP } from './settings/network.js';
import { POOL_HELP, POOL_SECTIONS, POOL_UI_HELP } from './settings/pool.js';
import { POOL_SCENES_UI_HELP } from './settings/pool-scenes.js';
import { REQUESTS_HELP, REQUESTS_SECTIONS } from './settings/requests.js';
import { SECURITY_HELP, SECURITY_SECTIONS, SECURITY_UI_HELP } from './settings/security.js';
import { CHANNELS_HELP, CHANNELS_SECTIONS } from './settings/channels.js';
import { PRELOAD_HELP, PRELOAD_SECTIONS } from './settings/preload.js';
import { DESKTOP_UI_HELP } from './settings/desktop.js';
import { SCHEDULES_HELP, SCHEDULES_SECTIONS } from './settings/schedules.js';
import { WEBHOOKS_HELP } from './settings/webhooks.js';
import { SHARES_HELP } from './settings/shares.js';
import { PROP_SHOP_HELP } from './settings/prop-shop.js';
import { THERMAL_HELP, THERMAL_SECTIONS, THERMAL_UI_HELP } from './settings/thermal.js';
import { DECISIONS_HELP } from './settings/decisions.js';
import { BACKUPS_HELP, BACKUPS_UI_HELP } from './settings/backups.js';
import { DOWNLOAD_GUARD_HELP, WATCHDOG_HELP, WATCHDOG_SECTIONS } from './settings/watchdog.js';
import { RADIO_SLICE_HELP } from './settings/radio-slice.js';
import { MOONLIGHT_HELP } from './settings/moonlight.js';
import { FRONTIER_HELP } from './settings/frontier.js';
import { GENERAL_SECTIONS } from './general.js';
import { RESTART_REQUIRED_SETTINGS } from './restart.js';

export type { HelpLink, HelpRange, HelpRisk, HelpTable, RiskyWhen, SectionHelp, SettingHelp } from './types.js';
export { RESTART_REQUIRED_SETTINGS, restartReason } from './restart.js';

/** Every setting of `config.json`, by path; settings read once at start carry their `restart` reason. */
export const SETTINGS_HELP: HelpTable = withRestart({
  ...AGENTS_HELP, ...GENERATORS_HELP, ...MODELS_HELP, ...MONITOR_HELP, ...NETWORK_HELP, ...POOL_HELP, ...REQUESTS_HELP, ...SECURITY_HELP, ...CHANNELS_HELP, ...SCHEDULES_HELP, ...WEBHOOKS_HELP, ...PRELOAD_HELP, ...THERMAL_HELP, ...DECISIONS_HELP, ...BACKUPS_HELP, ...WATCHDOG_HELP, ...DOWNLOAD_GUARD_HELP,
  ...EXPLORE_WORKFLOWS_HELP,
  ...CAST_SHOWRUNNER_HELP,
  ...RADIO_SLICE_HELP,
  ...SHARES_HELP, ...PROP_SHOP_HELP,
  // Moonlight Shift (settings/moonlight.ts).
  ...MOONLIGHT_HELP,
  // Frontier CLIs (settings/frontier.ts).
  ...FRONTIER_HELP,
});

function withRestart(table: HelpTable): HelpTable {
  const out: Record<string, SettingHelp> = { ...table };
  for (const [path, reason] of Object.entries(RESTART_REQUIRED_SETTINGS)) {
    const entry = out[path];
    if (entry) out[path] = { ...entry, restart: reason };
  }
  return out;
}

/** Controls drawn by hand (`ui.keys.scopes.admin`, `ui.agents.modes.bypass`, `ui.backup.include_secrets`, ...). */
export const UI_HELP: HelpTable = { ...AGENTS_UI_HELP, ...NETWORK_UI_HELP, ...POOL_UI_HELP, ...POOL_SCENES_UI_HELP, ...SECURITY_UI_HELP, ...DESKTOP_UI_HELP, ...THERMAL_UI_HELP, ...BACKUPS_UI_HELP };

/** Settings entries and `ui.*` entries together. */
export const ALL_HELP: HelpTable = { ...SETTINGS_HELP, ...UI_HELP };

/** The "What do these mean?" overview of each settings section, by section id. */
export const SECTION_HELP: Readonly<Record<string, SectionHelp>> = {
  ...GENERAL_SECTIONS, ...AGENTS_SECTIONS, ...GENERATORS_SECTIONS, ...MODELS_SECTIONS, ...NETWORK_SECTIONS, ...POOL_SECTIONS, ...REQUESTS_SECTIONS, ...SECURITY_SECTIONS, ...CHANNELS_SECTIONS, ...SCHEDULES_SECTIONS, ...PRELOAD_SECTIONS, ...THERMAL_SECTIONS, ...WATCHDOG_SECTIONS,
};

type Part = string | number;

/** Every prefix of every key, for the walk in `helpKeyFor`. */
let known: Set<string> | null = null;
function prefixes(): Set<string> {
  known ??= new Set(Object.keys(ALL_HELP).flatMap((key) => key.split('.').map((_p, i, all) => all.slice(0, i + 1).join('.'))));
  return known;
}

/**
 * The registry key for a concrete path (`['pool', 'models', 'image', 'vram_mb']` → `pool.models.*.vram_mb`), or
 * null. Segments are matched literally first, then as `*` (record keys such as model ids may hold dots themselves).
 * A dotted string is split on dots.
 */
export function helpKeyFor(path: readonly Part[] | string): string | null {
  const parts = typeof path === 'string' ? path.split('.') : path;
  const all = prefixes();
  let key = '';
  for (const part of parts) {
    const literal = key ? `${key}.${String(part)}` : String(part);
    const wild = key ? `${key}.*` : '*';
    if (typeof part === 'string' && all.has(literal)) key = literal;
    else if (all.has(wild)) key = wild;
    else return null;
  }
  return key in ALL_HELP ? key : null;
}

/** The help of the setting at `path` (config path or `ui.*` key). */
export function helpFor(path: readonly Part[] | string): SettingHelp | undefined {
  const key = helpKeyFor(path);
  return key ? ALL_HELP[key] : undefined;
}

const sameValue = (a: unknown, b: unknown): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);

/** Whether `value` is one of the risky values `when` names. Lists and records are searched by `contains`. */
export function isRiskyValue(when: RiskyWhen, value: unknown, before?: unknown): boolean {
  if ('changed' in when) return value !== undefined && !sameValue(value, before);
  if ('equals' in when) return when.equals.some((v) => sameValue(v, value));
  if ('contains' in when) {
    const items = Array.isArray(value) ? value : value && typeof value === 'object' ? Object.values(value) : [value];
    return items.some((item) => when.contains.some((v) => sameValue(v, item)));
  }
  if (typeof value !== 'number') return false;
  if ('above' in when) return value > when.above;
  return value < when.below;
}

/** In words: "on", "set to bypass", "contains *", "changed". */
export function riskyWhenText(when: RiskyWhen): string {
  const show = (v: unknown): string => (v === true ? 'on' : v === false ? 'off' : v === null ? 'empty' : String(v));
  if ('changed' in when) return 'changed';
  if ('equals' in when) return when.equals.length === 1 && typeof when.equals[0] === 'boolean' ? show(when.equals[0]) : `set to ${when.equals.map(show).join(' or ')}`;
  if ('contains' in when) return `includes ${when.contains.map(show).join(' or ')}`;
  if ('above' in when) return `above ${when.above}`;
  return `below ${when.below}`;
}

export interface RiskyChange {
  /** The concrete path (`['listeners', 0, 'host']`). */
  path: Part[];
  /** Its registry key (`listeners.*.host`). */
  key: string;
  help: SettingHelp;
  from: unknown;
  to: unknown;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function getAt(root: unknown, path: readonly Part[]): unknown {
  let cur = root;
  for (const p of path) {
    if (Array.isArray(cur)) cur = cur[Number(p)];
    else if (isRecord(cur)) cur = cur[String(p)];
    else return undefined;
  }
  return cur;
}

/** Concrete paths of `after` that a registry key with `*` stands for. */
function expand(key: string, root: unknown): Part[][] {
  let paths: Part[][] = [[]];
  for (const seg of key.split('.')) {
    const next: Part[][] = [];
    for (const p of paths) {
      if (seg !== '*') { next.push([...p, seg]); continue; }
      const v = getAt(root, p);
      if (Array.isArray(v)) v.forEach((_x, i) => next.push([...p, i]));
      else if (isRecord(v)) for (const k of Object.keys(v)) next.push([...p, k]);
    }
    paths = next;
  }
  return paths;
}

/**
 * The `danger` settings a change from `before` to `after` (two whole configs) moves into a risky value: what the
 * settings page asks to confirm before it saves, and what the server names in the audit entry.
 */
export function riskyChanges(before: unknown, after: unknown, table: HelpTable = SETTINGS_HELP, level: 'danger' | 'caution' = 'danger'): RiskyChange[] {
  const out: RiskyChange[] = [];
  for (const [key, help] of Object.entries(table)) {
    if (!help.riskyWhen || (level === 'danger' ? help.risk !== 'danger' : help.risk === 'safe')) continue;
    for (const path of expand(key, after)) {
      const to = getAt(after, path);
      const from = getAt(before, path);
      if (to === undefined || sameValue(from, to)) continue;
      if (isRiskyValue(help.riskyWhen, to, from) && ('changed' in help.riskyWhen || !isRiskyValue(help.riskyWhen, from))) out.push({ path, key, help, from, to });
    }
  }
  return out;
}

/** Leaf paths that differ between two configs, dotted (objects walked, arrays compared whole). For audit entries. */
export function changedPaths(before: unknown, after: unknown, path: Part[] = [], out: string[] = []): string[] {
  if (sameValue(before, after)) return out;
  if (isRecord(before) && isRecord(after)) {
    for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) changedPaths(before[k], after[k], [...path, k], out);
    return out;
  }
  out.push(path.join('.'));
  return out;
}

/** The settings section a registry key belongs to (`agents.sandbox.backend` → `agents`, `ui.keys.name` → `keys`). */
export function helpSection(key: string): string | null {
  const SECTIONS: [prefix: string, section: string][] = [
    ['ui.keys', 'keys'], ['ui.users', 'security'], ['ui.agents', 'agents'], ['ui.pool', 'pool'], ['ui.listeners', 'listeners'], ['ui.tunnel', 'tunnel'],
    ['ui.network', 'network'], ['ui.backup', 'backup'], ['ui.mail', 'mail'], ['ui.services', 'services'],
    ['models', 'models'], ['settings.llm', 'models'], ['settings.models', 'models'], ['pool', 'pool'], ['generators', 'generators'], ['agents', 'agents'],
    ['settings.queue', 'requests'], ['settings.batches', 'requests'], ['settings.web_tools', 'requests'], ['settings.decisions', 'requests'],
    ['settings.auth', 'security'], ['settings.limits', 'security'], ['settings.cors', 'security'], ['settings.shares', 'security'],
    ['settings.tunnel', 'tunnel'], ['settings.network', 'network'], ['settings.mail', 'mail'],
    ['listeners', 'listeners'], ['hosts', 'listeners'], ['web', 'listeners'], ['settings.logging', 'logging'], ['settings.incognito', 'logging'], ['monitor', 'logging'], ['channels', 'channels'], ['schedules', 'schedules'], ['webhooks', 'agents'], ['backups', 'backup'], ['watchdog', 'notifications'],
    ['radio', 'generators'], ['daily_slice', 'agents'],
  ];
  return SECTIONS.find(([p]) => key === p || key.startsWith(`${p}.`))?.[1] ?? null;
}

export interface HelpHit {
  key: string;
  help: SettingHelp;
  /** Higher is better: a match in the path or title beats one in the details. */
  score: number;
}

/** Entries whose path, title, text or keywords hold every word of `query`, best first. */
export function searchHelp(query: string, table: HelpTable = ALL_HELP, limit = 30): HelpHit[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const hits: HelpHit[] = [];
  for (const [key, help] of Object.entries(table)) {
    const name = `${key.replace(/[._*]/g, ' ')} ${help.title ?? ''}`.toLowerCase();
    const head = `${help.summary} ${(help.keywords ?? []).join(' ')}`.toLowerCase();
    const body = `${help.details} ${help.when} ${(help.risks ?? []).join(' ')} ${(help.examples ?? []).join(' ')} ${help.recommended}`.toLowerCase();
    let score = 0;
    let all = true;
    for (const w of words) {
      const s = (name.includes(w) ? 6 : 0) + (head.includes(w) ? 3 : 0) + (body.includes(w) ? 1 : 0);
      if (s === 0) { all = false; break; }
      score += s;
    }
    if (all) hits.push({ key, help, score: score + (help.risk === 'danger' ? 0.5 : 0) });
  }
  return hits.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key)).slice(0, limit);
}
