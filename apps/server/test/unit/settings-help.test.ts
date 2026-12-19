/**
 * The settings help registry (packages/shared/src/help) against the schema `GET /api/settings/schema` serves:
 * every setting has an entry (the failure lists the missing paths), and every entry is complete and its links work.
 * A new setting cannot ship without help: add its entry to the file of its area under packages/shared/src/help/settings/.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import * as shared from '@moonpie/shared';
import {
  ALL_HELP, AgentsConfigSchema, ConfigSchema, PERMISSION_MODES, ROLES, SCOPES, SECTION_HELP, SETTINGS_HELP, UI_HELP,
  changedPaths, helpFor, helpKeyFor, isRiskyValue, riskyChanges, searchHelp, type SettingHelp,
} from '@moonpie/shared';
import { EXTENSION_SECTIONS } from '../../src/config/store.js';
import { GeneratorsConfigSchema } from '../../src/generators/files.js';
import { MonitorConfigSchema } from '../../src/monitor/config.js';
import { PoolConfigSchema } from '../../src/pool/config.js';

const repo = resolve(import.meta.dirname, '../../../..');

/** The schema of each extension section. A section added to EXTENSION_SECTIONS must be added here too. */
const SECTION_SCHEMAS: Record<string, z.ZodType | undefined> = {
  pool: PoolConfigSchema,
  generators: GeneratorsConfigSchema,
  monitor: MonitorConfigSchema,
  agents: AgentsConfigSchema,
  channels: (shared as Record<string, unknown>)['ChannelsConfigSchema'] as z.ZodType | undefined,
  preload: shared.PreloadConfigSchema,
  schedules: shared.SchedulesConfigSchema,
  webhooks: shared.WebhooksConfigSchema,
  thermal: shared.ThermalConfigSchema,
  backups: shared.BackupsConfigSchema,
  watchdog: shared.WatchdogConfigSchema,
  radio: shared.RadioConfigSchema,
  daily_slice: shared.SliceConfigSchema,
  moonlight: shared.MoonlightConfigSchema,
  frontier: shared.FrontierConfigSchema,
};

interface Node {
  type?: string | string[];
  properties?: Record<string, Node>;
  additionalProperties?: Node | boolean;
  items?: Node | false;
  prefixItems?: Node[];
  anyOf?: Node[];
  oneOf?: Node[];
  enum?: unknown[];
}

/** The same document `GET /api/settings/schema` serves (ConfigStore.jsonSchema with every extension registered). */
function fullSchema(): Node {
  const options = { io: 'input', unrepresentable: 'any' } as const;
  const schema = z.toJSONSchema(ConfigSchema, options) as Node;
  for (const section of EXTENSION_SECTIONS) {
    const s = SECTION_SCHEMAS[section];
    if (!s) continue;
    const { $schema: _d, ...body } = z.toJSONSchema(s, options) as Record<string, unknown>;
    schema.properties = { ...schema.properties, [section]: body as Node };
  }
  return schema;
}

const typesOf = (n: Node): string[] => (Array.isArray(n.type) ? n.type : n.type ? [n.type] : []);

/** Every node with its path (`*` for list items and record values); union branches are merged. */
function walk(node: Node, path: string[], out: Map<string, Node>): Map<string, Node> {
  const branches = [node, ...(node.anyOf ?? []), ...(node.oneOf ?? [])].filter((b) => !typesOf(b).includes('null'));
  if (path.length) {
    const key = path.join('.');
    const typed = branches.find((b) => b.type !== undefined || b.enum) ?? node;
    if (!out.has(key)) out.set(key, typed);
  }
  for (const b of branches) {
    for (const [k, child] of Object.entries(b.properties ?? {})) walk(child, [...path, k], out);
    if (typeof b.additionalProperties === 'object' && Object.keys(b.additionalProperties).length > 0) walk(b.additionalProperties, [...path, '*'], out);
    if (b.items && typeof b.items === 'object' && !b.prefixItems) walk(b.items, [...path, '*'], out);
  }
  return out;
}

const nodes = walk(fullSchema(), [], new Map());
/** Paths that need an entry: a list item or record value (`….*`) is explained by its parent. */
const needed = [...nodes.keys()].filter((p) => !p.endsWith('*') && p !== 'settings');
const isNumber = (n: Node): boolean => typesOf(n).some((t) => t === 'integer' || t === 'number');

function slugs(file: string): Set<string> {
  const text = readFileSync(file, 'utf8');
  return new Set([...text.matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) => (m[1] as string).trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s/g, '-')));
}

describe('every setting has help', () => {
  it('knows every extension section', () => {
    const missing = EXTENSION_SECTIONS.filter((s) => !(s in SECTION_SCHEMAS));
    expect(missing, `add the schema of these sections to SECTION_SCHEMAS in this test: ${missing.join(', ')}`).toEqual([]);
  });

  it('has an entry for every path of the settings schema', () => {
    const missing = needed.filter((p) => !SETTINGS_HELP[p]);
    expect(missing, `settings without help (add them to packages/shared/src/help/settings/<area>.ts):\n  ${missing.join('\n  ')}\n`).toEqual([]);
  });

  it('has no entry for a setting that is gone', () => {
    // An entry below an open object (a section whose schema is not registered yet) is allowed.
    const open = (key: string): boolean => key.split('.').some((_p, i, all) => {
      const n = nodes.get(all.slice(0, i + 1).join('.'));
      return !!n && !n.properties && (n.additionalProperties === undefined || (typeof n.additionalProperties === 'object' && Object.keys(n.additionalProperties).length === 0));
    });
    const stale = Object.keys(SETTINGS_HELP).filter((k) => !nodes.has(k) && !open(k));
    expect(stale, `help entries for settings the schema does not have:\n  ${stale.join('\n  ')}\n`).toEqual([]);
  });

  it('gives every number its unit and range', () => {
    const bare = needed.filter((p) => SETTINGS_HELP[p] && isNumber(nodes.get(p) as Node) && !SETTINGS_HELP[p]?.range);
    expect(bare, `numeric settings without \`range\`:\n  ${bare.join('\n  ')}\n`).toEqual([]);
  });

  it('names the risky value of every dangerous switch', () => {
    const vague = needed.filter((p) => {
      const h = SETTINGS_HELP[p];
      const n = nodes.get(p) as Node;
      return h?.risk === 'danger' && (typesOf(n).includes('boolean') || !!n.enum) && !h.riskyWhen;
    });
    expect(vague, `danger switches without \`riskyWhen\`:\n  ${vague.join('\n  ')}\n`).toEqual([]);
  });

  it('explains every scope, permission mode and role', () => {
    const missing = [
      ...SCOPES.map((s) => `ui.keys.scopes.${s}`), ...PERMISSION_MODES.map((m) => `ui.agents.modes.${m}`), ...ROLES.map((r) => `ui.users.roles.${r}`),
    ].filter((k) => !UI_HELP[k]);
    expect(missing).toEqual([]);
  });
});

describe('help content lint', () => {
  const entries = Object.entries(ALL_HELP) as [string, SettingHelp][];
  const problems = (check: (key: string, h: SettingHelp) => string | null): string[] => entries.map(([k, h]) => check(k, h)).filter((x): x is string => x !== null);

  it('fills every field', () => {
    expect(problems((k, h) => {
      const empty = (['summary', 'details', 'when', 'recommended'] as const).filter((f) => !h[f]?.trim());
      return empty.length ? `${k}: empty ${empty.join(', ')}` : null;
    })).toEqual([]);
  });

  it('keeps the summary to one line', () => {
    expect(problems((k, h) => (h.summary.includes('\n') || h.summary.length > 220 ? `${k}: summary is ${h.summary.length} characters` : null))).toEqual([]);
  });

  it('gives risks and examples to every caution and danger entry', () => {
    expect(problems((k, h) => (h.risk !== 'safe' && (!h.risks?.length || !h.examples?.length || [...h.risks, ...h.examples].some((t) => !t.trim())) ? `${k}: ${h.risk} without risks or examples` : null))).toEqual([]);
  });

  it('writes plain text: no em dashes, no unbalanced code spans', () => {
    expect(problems((k, h) => {
      const text = [h.summary, h.details, h.when, h.recommended, ...(h.risks ?? []), ...(h.examples ?? [])];
      if (text.some((t) => t.includes('—'))) return `${k}: em dash`;
      if (text.some((t) => (t.match(/`/g)?.length ?? 0) % 2 === 1)) return `${k}: odd number of backticks`;
      return null;
    })).toEqual([]);
  });

  it('has links that resolve', () => {
    const anchors = new Map<string, Set<string>>();
    expect(problems((k, h) => {
      for (const link of h.related ?? []) {
        if (!link.label.trim()) return `${k}: a link without a label`;
        const targets = [link.setting, link.doc, link.page].filter(Boolean).length;
        if (targets !== 1) return `${k}: link "${link.label}" needs exactly one of setting, doc, page`;
        if (link.setting && !ALL_HELP[link.setting] && !nodes.has(link.setting)) return `${k}: link to unknown setting ${link.setting}`;
        if (link.page && !link.page.startsWith('/')) return `${k}: page ${link.page} is not a route`;
        if (link.doc) {
          const [file, anchor] = link.doc.split('#') as [string, string | undefined];
          const full = join(repo, file);
          if (!file.startsWith('docs/') || file.startsWith('docs/legacy') || !existsSync(full)) return `${k}: doc ${file} does not exist`;
          if (anchor) {
            if (!anchors.has(full)) anchors.set(full, slugs(full));
            if (!anchors.get(full)?.has(anchor)) return `${k}: ${file} has no heading #${anchor}`;
          }
        }
      }
      return null;
    })).toEqual([]);
  });

  it('has an overview for the sections with settings', () => {
    for (const id of ['agents', 'pool', 'generators', 'models', 'requests', 'security', 'keys', 'tunnel', 'network', 'mail', 'listeners', 'logging', 'backup']) {
      expect(SECTION_HELP[id]?.intro, id).toBeTruthy();
      expect(SECTION_HELP[id]?.points.length, id).toBeGreaterThan(0);
    }
  });
});

describe('help lookups', () => {
  it('finds an entry through record keys and list indexes', () => {
    expect(helpKeyFor(['pool', 'models', 'image', 'vram_mb'])).toBe('pool.models.*.vram_mb');
    expect(helpKeyFor(['listeners', 0, 'host'])).toBe('listeners.*.host');
    expect(helpKeyFor('agents.allow_unsandboxed')).toBe('agents.allow_unsandboxed');
    expect(helpKeyFor(['nope'])).toBeNull();
    expect(helpFor('ui.keys.scopes.admin')?.risk).toBe('danger');
  });

  it('tells a risky value from a safe one', () => {
    expect(isRiskyValue({ equals: [true] }, true)).toBe(true);
    expect(isRiskyValue({ equals: [true] }, false)).toBe(false);
    expect(isRiskyValue({ contains: ['*'] }, ['https://a.example', '*'])).toBe(true);
    expect(isRiskyValue({ contains: ['bypass'] }, { key1: 'auto', key2: 'bypass' })).toBe(true);
    expect(isRiskyValue({ below: 10 }, 5)).toBe(true);
    expect(isRiskyValue({ changed: true }, 'b', 'a')).toBe(true);
    expect(isRiskyValue({ changed: true }, 'a', 'a')).toBe(false);
  });

  it('names the dangerous settings a change turns on, and only those', () => {
    const before = ConfigSchema.parse({});
    const after = structuredClone(before) as typeof before & { agents: Record<string, unknown> };
    after.agents = { allow_unsandboxed: true, sessions: { max_mode: 'bypass' } };
    after.listeners = [{ ...before.listeners[0]!, host: '0.0.0.0' }];
    const keys = riskyChanges({ ...before, agents: {} }, after).map((c) => c.key).sort();
    expect(keys).toEqual(['agents.allow_unsandboxed', 'agents.sessions.max_mode', 'listeners.*.host']);
    // Already risky before: nothing new to confirm.
    expect(riskyChanges(after, after)).toEqual([]);
    // Turning a risk off is never asked about.
    expect(riskyChanges(after, { ...before, agents: { allow_unsandboxed: false } })).toEqual([]);
  });

  it('lists changed leaves for the audit log', () => {
    expect(changedPaths({ a: { b: 1, c: 2 }, d: [1] }, { a: { b: 1, c: 3 }, d: [2] })).toEqual(['a.c', 'd']);
  });

  it('searches the help text, not only the names', () => {
    expect(searchHelp('bubblewrap').map((h) => h.key)).toContain('agents.allow_unsandboxed');
    expect(searchHelp('unsandboxed')[0]?.key).toBe('agents.allow_unsandboxed');
    expect(searchHelp('')).toEqual([]);
  });
});
