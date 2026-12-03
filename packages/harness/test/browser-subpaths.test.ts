/**
 * `@moonpie/harness/json-repair` and `@moonpie/harness/toolcall-text` are imported by the web app's chat (in the
 * browser), so these two modules must stay free of Node built-ins and of other harness modules.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const root = new URL('../', import.meta.url);
const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')) as { exports: Record<string, { types: string; import: string }> };

describe('browser-safe subpath exports', () => {
  it.each([
    ['./json-repair', 'json-repair'],
    ['./toolcall-text', 'toolcall-text'],
  ])('%s points at dist/llm/%s', (subpath, file) => {
    expect(pkg.exports[subpath]).toEqual({ types: `./dist/llm/${file}.d.ts`, import: `./dist/llm/${file}.js` });
  });

  it.each(['json-repair', 'toolcall-text'])('src/llm/%s.ts imports nothing but its sibling', (file) => {
    const src = readFileSync(new URL(`src/llm/${file}.ts`, root), 'utf8');
    const imports = [...src.matchAll(/^\s*import[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    for (const spec of imports) expect(spec).toBe('./json-repair.js');
    expect(src).not.toMatch(/\b(process|Buffer|require)\b[.(]/);
  });
});
