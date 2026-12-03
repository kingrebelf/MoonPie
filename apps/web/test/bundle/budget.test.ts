/**
 * First-load budget of the real web bundle (UI-10 / OPT-10). Builds the app with the real `vite.config.ts` into a
 * temporary folder, follows the scripts `index.html` loads and everything they import statically, and checks that
 * this first-load JavaScript stays under the budget and does not carry the settings help texts or the config schema
 * descriptions (both belong to the lazy routes that use them: Settings, Keys, Docs).
 *
 * The numbers when this test was written (2026-12-01): 734 KB raw / 207 KB brotli, down from 1446 KB / 387 KB when
 * the whole `@moonpie/shared` build was one 741 KB chunk on every page. Raise the budget only on purpose.
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { brotliCompressSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'vite';
import { SETTINGS_HELP } from '@moonpie/shared/help';

const ROOT = resolve(__dirname, '../..');
const BUDGET_RAW = 800 * 1024;
const BUDGET_BROTLI = 240 * 1024;

let out = '';
let assets = '';
let entry: string[] = [];

/** Files a chunk imports statically (`import … from "./x.js"`, `import "./x.js"`); dynamic `import()` is lazy. */
function staticImports(file: string): string[] {
  const text = readFileSync(join(assets, file), 'utf8');
  return [...text.matchAll(/(?:from|import)\s*"\.\/([^"]+\.js)"/g)].map((m) => m[1] as string);
}

beforeAll(async () => {
  out = mkdtempSync(join(tmpdir(), 'moonpie-web-budget-'));
  assets = join(out, 'assets');
  // Vitest runs with NODE_ENV=test, which would bundle React's development build: build as `npm run build` does.
  const env = { mock: process.env.VITE_MOCK, node: process.env.NODE_ENV };
  delete process.env.VITE_MOCK;
  process.env.NODE_ENV = 'production';
  try {
    await build({ root: ROOT, configFile: join(ROOT, 'vite.config.ts'), mode: 'production', logLevel: 'silent', build: { outDir: out, emptyOutDir: true } });
  } finally {
    if (env.mock !== undefined) process.env.VITE_MOCK = env.mock;
    if (env.node === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = env.node;
  }
  const html = readFileSync(join(out, 'index.html'), 'utf8');
  const roots = [...html.matchAll(/(?:src|href)="\/assets\/([^"]+\.js)"/g)].map((m) => m[1] as string);
  const seen = new Set<string>();
  const stack = [...roots];
  while (stack.length) {
    const file = stack.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    stack.push(...staticImports(file));
  }
  entry = [...seen];
}, 180_000);

afterAll(() => {
  if (out) rmSync(out, { recursive: true, force: true });
});

/** Plain-text needles from the help registry (no quotes or escapes, so they appear verbatim in the minified JS). */
function helpNeedles(count: number): string[] {
  const out: string[] = [];
  for (const entry of Object.values(SETTINGS_HELP)) {
    const m = /^[A-Za-z0-9 ,.()-]{40}/.exec(entry.details);
    if (m) out.push(m[0]);
    if (out.length >= count) break;
  }
  return out;
}

describe('first-load JavaScript of the web app', () => {
  it('finds the entry scripts', () => {
    expect(entry.length).toBeGreaterThan(2);
  });

  it('stays under the budget', () => {
    let raw = 0;
    let br = 0;
    for (const file of entry) {
      const bytes = readFileSync(join(assets, file));
      raw += bytes.length;
      br += brotliCompressSync(bytes).length;
    }
    expect(raw, `first-load JS is ${Math.round(raw / 1024)} KB raw`).toBeLessThan(BUDGET_RAW);
    expect(br, `first-load JS is ${Math.round(br / 1024)} KB brotli`).toBeLessThan(BUDGET_BROTLI);
  });

  it('does not carry the settings help texts, which ship in a lazy chunk', () => {
    const needles = helpNeedles(5);
    expect(needles.length).toBe(5);
    const first = entry.map((file) => readFileSync(join(assets, file), 'utf8')).join('\n');
    for (const needle of needles) expect(first.includes(needle), needle).toBe(false);
    // The needles do appear in the build (in the lazy help chunk), so the check above is not vacuous.
    const all = readdirSync(assets).filter((f) => f.endsWith('.js')).map((f) => readFileSync(join(assets, f), 'utf8')).join('\n');
    for (const needle of needles) expect(all.includes(needle), needle).toBe(true);
  });

  it('does not carry the config schema descriptions', () => {
    const first = entry.map((file) => readFileSync(join(assets, file), 'utf8')).join('\n');
    // `.describe()` texts of `packages/shared/src/config.ts`: dropped with the inert schemas (see vite.config.ts).
    expect(first.includes('Other names clients may send; they resolve to')).toBe(false);
    expect(first.includes('Context tokens per slot, reported by')).toBe(false);
  });
});
