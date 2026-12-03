/**
 * UI-31: a fire-and-forget `void call(...)` must handle its failure (`.catch`, a `.then` with a rejection handler, or
 * `callOrToast` from lib/call-or-toast.ts); a bare one fails silently, which for "Stop all" means agents keep running
 * while the window says nothing.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(__dirname, '../src/renderer');

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : /\.tsx?$/.test(name) ? [path] : [];
  });
}

/** Index after the bracket that closes the one before `from`, and how many top-level commas it held. */
function balanced(s: string, from: number): { end: number; commas: number } {
  let depth = 1;
  let commas = 0;
  let i = from;
  while (depth && i < s.length) {
    const c = s[i]!;
    if ('([{'.includes(c)) depth += 1;
    else if (')]}'.includes(c)) depth -= 1;
    else if (c === ',' && depth === 1) commas += 1;
    i += 1;
  }
  return { end: i, commas };
}

/** The `void call(` sites in `source` whose failure is not handled, as line numbers. */
export function bareCalls(source: string): number[] {
  const out: number[] = [];
  for (const m of source.matchAll(/void call\(/g)) {
    let i = balanced(source, m.index + m[0].length).end;
    let handled = false;
    for (;;) {
      const rest = source.slice(i).trimStart();
      const at = source.length - rest.length;
      if (rest.startsWith('.catch(')) { handled = true; break; }
      if (rest.startsWith('.then(')) {
        const r = balanced(source, at + 6);
        i = r.end;
        if (r.commas >= 1) { handled = true; break; }
        continue;
      }
      if (rest.startsWith('.finally(')) { i = balanced(source, at + 9).end; continue; }
      break;
    }
    if (!handled) out.push(source.slice(0, m.index).split('\n').length);
  }
  return out;
}

describe('IPC calls handle their failures', () => {
  it('the checker sees handled and bare calls', () => {
    expect(bareCalls("void call('a').catch(() => {});")).toEqual([]);
    expect(bareCalls("void call('a', { x: f(1) }).then((v) => v, () => null);")).toEqual([]);
    expect(bareCalls("void call('a').then((v) => v).catch(fail);")).toEqual([]);
    expect(bareCalls("\nvoid call('app.panic');")).toEqual([2]);
    expect(bareCalls("void call('a').then((v) => v);")).toEqual([1]);
  });

  it('no renderer file has a bare `void call(...)`', () => {
    const bare = files(SRC).flatMap((f) => bareCalls(readFileSync(f, 'utf8')).map((line) => `${relative(SRC, f)}:${line}`));
    expect(bare).toEqual([]);
  });
});
