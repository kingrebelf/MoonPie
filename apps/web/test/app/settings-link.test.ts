/** UI-39: every <SettingsLink section="…"> names a real Settings section; the pool glossary is used for its labels. */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { POOL_WORDS, drainWord } from '@moonpie/shared';
import { SETTINGS_SECTIONS } from '../../src/app/nav';

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : /\.tsx?$/.test(name) ? [p] : [];
  });
}

describe('SettingsLink', () => {
  it('only links sections that exist', () => {
    const ids = new Set<string>(SETTINGS_SECTIONS.map((s) => s.id));
    const used: string[] = [];
    for (const f of files(join(__dirname, '../../src'))) {
      for (const m of readFileSync(f, 'utf8').matchAll(/<SettingsLink\s+section="([^"]+)"/g)) used.push(m[1]!);
    }
    expect(used.length).toBeGreaterThan(3);
    expect(used.filter((id) => !ids.has(id))).toEqual([]);
  });

  it('no stale plain-text section names are left', () => {
    const stale = /Settings → Pool\b|Settings → Language models|the Services page has|The monitor has the full log/;
    const hits = files(join(__dirname, '../../src')).filter((f) => !f.includes('gallery') && stale.test(readFileSync(f, 'utf8')));
    expect(hits).toEqual([]);
  });

  it('a drained GPU reads Draining until it is empty', () => {
    expect(drainWord(2)).toBe(POOL_WORDS.draining);
    expect(drainWord(0)).toBe(POOL_WORDS.drained);
  });
});
