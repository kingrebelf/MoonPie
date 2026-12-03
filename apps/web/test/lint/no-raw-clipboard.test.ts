import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The web app, the shared UI kit and the desktop renderer copy through `copyText` / `useCopy` of
 * `packages/ui/src/lib/clipboard.ts` (with a fallback for plain-HTTP LAN installs, where `navigator.clipboard` is
 * undefined), and ask with `ConfirmDialog` / `useConfirm` instead of the browser's native dialogs.
 */
const repo = resolve(import.meta.dirname, '../../../..');
const ROOTS = ['apps/web/src', 'packages/ui/src', 'apps/desktop/src/renderer'];

function files(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...files(p));
    else if (/\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

function scan(pattern: RegExp, allow: (rel: string) => boolean): string[] {
  const hits: string[] = [];
  for (const root of ROOTS) {
    for (const f of files(join(repo, root))) {
      const rel = relative(repo, f);
      if (allow(rel)) continue;
      readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
        // Comments may name the APIs.
        const code = line.replace(/\/\/.*$/, '').replace(/^\s*\*.*$/, '');
        if (pattern.test(code)) hits.push(`${rel}:${i + 1}: ${line.trim()}`);
      });
    }
  }
  return hits;
}

describe('one clipboard helper', () => {
  it('nothing but packages/ui/src/lib/clipboard.ts touches navigator.clipboard', () => {
    const hits = scan(/navigator\.clipboard/, (rel) => rel === 'packages/ui/src/lib/clipboard.ts');
    expect(hits, `use copyText / useCopy from @moonpie/ui:\n${hits.join('\n')}`).toEqual([]);
  });
});

describe('no native dialogs', () => {
  it('no window.confirm, window.alert or window.prompt', () => {
    const hits = scan(/\b(window|globalThis)\.(confirm|alert|prompt)\s*\(/, () => false);
    expect(hits, `use useConfirm / ConfirmDialog from @moonpie/ui:\n${hits.join('\n')}`).toEqual([]);
  });
});
