// SEC-F11: source-level gates. Each fails when new code repeats a pattern the security review had to chase down.
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = new URL('../../src/', import.meta.url).pathname;

function sources(dir = SRC): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith('.ts') ? [path] : [];
  });
}

/** The text from the `(` at `open` to its matching `)` (strings and template literals are not parsed: good enough for call sites). */
function balanced(text: string, open: number): string {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    if (text[index] === '(') depth += 1;
    else if (text[index] === ')' && --depth === 0) return text.slice(open, index + 1);
  }
  return text.slice(open);
}

const CHILD_PROCESS_FUNCTIONS = ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork'];

/** Call sites of the functions a file imports from node:child_process, as `file:line`, and whether each names `env`. */
export function childProcessCalls(file: string, text: string): { where: string; hasEnv: boolean }[] {
  const imported = /import\s*\{([^}]*)\}\s*from\s*'node:child_process'/.exec(text)?.[1];
  if (!imported) return [];
  const names = imported.split(',').map((part) => part.trim().split(/\s+as\s+/).pop()!.trim()).filter((name) => CHILD_PROCESS_FUNCTIONS.includes(name));
  const calls: { where: string; hasEnv: boolean }[] = [];
  for (const name of names) {
    // A call, not a method (`.spawn(`), a definition (`private spawn(`, `function spawn(`) or a longer name.
    const re = new RegExp(`(?<![\\w.$])(?<!function\\s)(?<!private\\s)${name}\\(`, 'g');
    for (const match of text.matchAll(re)) {
      const args = balanced(text, match.index + name.length);
      const line = text.slice(0, match.index).split('\n').length;
      calls.push({ where: `${relative(SRC, file)}:${line}`, hasEnv: /\benv\b/.test(args) });
    }
  }
  return calls;
}

describe('security gates (SEC-F11)', () => {
  it('every child process the server starts is given an explicit environment (SEC-31)', () => {
    const calls = sources().flatMap((file) => childProcessCalls(file, readFileSync(file, 'utf8')));
    expect(calls.length).toBeGreaterThan(10);
    expect(calls.filter((call) => !call.hasEnv).map((call) => call.where)).toEqual([]);
  });

  it('the gate sees a spawn without env', () => {
    const text = "import { spawn } from 'node:child_process';\nspawn('x', [], { stdio: 'ignore' });\nthis.spawn('y');\nspawn('z', [], { env: {} });\n";
    expect(childProcessCalls(join(SRC, 'x.ts'), text)).toEqual([{ where: 'x.ts:2', hasEnv: false }, { where: 'x.ts:4', hasEnv: true }]);
  });

  /**
   * `new RegExp(...)` outside util/regex-worker.ts, per file, as reviewed. Request data may be compiled on the main
   * thread only to report a syntax error (it never runs there), or after escaping or stripping it to a literal.
   * A new site fails this test: route request data through runRegex (SEC-02), or review it and add it here.
   */
  const REVIEWED_REGEXP: Record<string, number> = {
    'admin/desktop-releases.ts': 3, // escaped version string
    'channels/discord.ts': 1, // the bot's numeric id
    'channels/telegram.ts': 2, // the bot's user name from Telegram (word characters)
    'generators/covers.ts': 1, // constant
    'generators/schema.ts': 1, // patterns of worker manifests, not of requests
    'generators/training/library/downloads.ts': 1, // request text stripped to [A-Za-z0-9]
    'generators/training/library/images.ts': 2, // syntax check only (runs in the regex worker); escaped literal
    'generators/training/library/library.ts': 1, // syntax check only (runs in the regex worker)
    'llm/dialects.ts': 1, // escaped model name
    'mcp/caller.ts': 1, // registered route paths (cached), not request data
    'models/hardware.ts': 1, // constant /proc/meminfo field names
    'models/library.ts': 1, // a quantisation name from the model file, [-] widened
    'monitor/collectors/host.ts': 1, // constant /proc/meminfo field names
    'preload/system.ts': 2, // constant /proc field names
    'util/regex-worker.ts': 1, // the worker itself
  };

  it('no new RegExp is compiled from request data on the main thread', () => {
    const found: Record<string, number> = {};
    for (const file of sources()) {
      const count = (readFileSync(file, 'utf8').match(/\bnew RegExp\(/g) ?? []).length;
      if (count) found[relative(SRC, file)] = count;
    }
    expect(found).toEqual(REVIEWED_REGEXP);
  });
});
