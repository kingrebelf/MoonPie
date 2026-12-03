/**
 * The settings help registry in the web UI: every section has its "What do these mean?" overview, every help key a
 * page names exists, the search finds settings by what they do, and the save asks before dangerous values.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigSchema, SECTION_HELP, helpFor, helpSection, riskyChanges, searchHelp } from '@moonpie/shared';
import { SETTINGS_SECTIONS } from '../../src/app/nav';
import { hitLabel } from '../../src/pages/settings/HelpSearch';

const SRC = resolve(import.meta.dirname, '../../src');
const files = (dir: string): string[] => readdirSync(dir).flatMap((n) => { const f = join(dir, n); return statSync(f).isDirectory() ? files(f) : /\.tsx?$/.test(n) ? [f] : []; });

describe('settings help in the web UI', () => {
  it('has an overview for every settings section', () => {
    const missing = SETTINGS_SECTIONS.map((s) => s.id).filter((id) => !SECTION_HELP[id]);
    expect(missing).toEqual([]);
  });

  it('names only help keys that exist', () => {
    const keys = new Set<string>();
    for (const f of files(SRC)) {
      const text = readFileSync(f, 'utf8');
      for (const m of text.matchAll(/(?:path|help|helpKey)="(ui\.[^"]+)"/g)) keys.add(m[1] as string);
      for (const m of text.matchAll(/'(ui\.[a-z_]+\.[a-z0-9_.:-]+)'/g)) keys.add(m[1] as string);
    }
    expect(keys.size).toBeGreaterThan(15);
    expect([...keys].filter((k) => !helpFor(k))).toEqual([]);
  });

  it('leads every search hit to a section the nav knows', () => {
    const ids = new Set<string>([...SETTINGS_SECTIONS.map((s) => s.id), 'keys']);
    for (const q of ['internet', 'password', 'sandbox', 'gpu', 'backup', 'retention']) {
      const hits = searchHelp(q);
      expect(hits.length, q).toBeGreaterThan(0);
      for (const h of hits) {
        const section = helpSection(h.key);
        if (section && section !== 'channels' && !h.key.startsWith('ui.desktop')) expect(ids.has(section), `${h.key} → ${section}`).toBe(true);
        expect(hitLabel(h)).toBeTruthy();
      }
    }
  });

  it('asks before saving dangerous values, not safe ones', () => {
    const before = ConfigSchema.parse({});
    const after = structuredClone(before) as Record<string, unknown> & typeof before;
    after.settings = { ...before.settings, cors: { origins: ['*'] }, queue: { ...before.settings.queue, heartbeat_s: 20 } };
    after['agents'] = { allow_unsandboxed: true };
    const keys = riskyChanges(before, after).map((c) => c.key);
    expect(keys).toContain('agents.allow_unsandboxed');
    expect(keys).not.toContain('settings.queue.heartbeat_s');
    for (const c of riskyChanges(before, after)) {
      expect(c.help.risks?.length, c.key).toBeGreaterThan(0);
      expect(c.help.examples?.length, c.key).toBeGreaterThan(0);
    }
  });
});
