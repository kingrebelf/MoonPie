/**
 * The real web bundle does not contain zod: `vite.config.ts` aliases it to `src/api/zod-inert.ts`, where building a
 * schema is a no-op and running one throws. So nothing outside the in-app mock may import zod, or a `*Schema` VALUE
 * of the shared contract (types are fine: they are erased). This test reads the sources and fails on the first one
 * that does.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = resolve(__dirname, '../../src');
/** The mock runs the real schemas (it is a separate chunk, loaded only with `VITE_MOCK=1`); the stub is the stub. */
const EXEMPT = (file: string): boolean => file.startsWith('api/mock/') || file === 'api/zod-inert.ts';

function files(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) files(full, out);
    else if (/\.tsx?$/.test(name) && !name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

/** Value names a file imports, per module specifier (`import type` and inline `type` names left out). */
export function valueImports(source: string): { from: string; names: string[] }[] {
  const out: { from: string; names: string[] }[] = [];
  const re = /import\s+(type\s+)?([^;]*?)\s+from\s+['"]([^'"]+)['"]/g;
  for (let m = re.exec(source); m; m = re.exec(source)) {
    if (m[1]) continue;
    const clause = m[2] as string;
    const names: string[] = [];
    const braces = /\{([^}]*)\}/.exec(clause);
    if (braces) for (const part of (braces[1] as string).split(',')) {
      const name = part.trim();
      if (!name || /^type\s/.test(name)) continue;
      names.push((name.split(/\s+as\s+/)[0] as string).trim());
    }
    const rest = clause.replace(/\{[^}]*\}/, '').replace(/,/g, ' ').trim();
    if (rest) names.push(...rest.split(/\s+/).filter((n) => n && n !== '*' && n !== 'as'));
    out.push({ from: m[3] as string, names });
  }
  return out;
}

const fromContract = (from: string): boolean => from === '@moonpie/shared' || /(^|\/)api(\/(types|index))?$/.test(from) || /(^|\/)types$/.test(from);

describe('the real bundle carries no zod', () => {
  const sources = files(SRC).map((full) => ({ file: relative(SRC, full).replace(/\\/g, '/'), text: readFileSync(full, 'utf8') })).filter((s) => !EXEMPT(s.file));

  it('finds the sources', () => {
    expect(sources.length).toBeGreaterThan(100);
  });

  it('reads import clauses the way the check needs', () => {
    const got = valueImports("import { ApiError, type Role, UserCreateSchema as U } from '../api';\nimport type { XSchema } from '@moonpie/shared';\nimport z, { a } from 'zod';");
    expect(got).toEqual([{ from: '../api', names: ['ApiError', 'UserCreateSchema'] }, { from: 'zod', names: ['a', 'z'] }]);
  });

  it('no file outside the mock imports zod', () => {
    const offenders = sources.filter((s) => valueImports(s.text).some((i) => i.from === 'zod' || i.from.startsWith('zod/'))).map((s) => s.file);
    expect(offenders).toEqual([]);
  });

  it('no file outside the mock imports a schema value of the shared contract', () => {
    const offenders: string[] = [];
    for (const s of sources) {
      for (const i of valueImports(s.text)) {
        if (!fromContract(i.from)) continue;
        for (const name of i.names) if (/Schema$/.test(name)) offenders.push(`${s.file}: ${name} from '${i.from}'`);
      }
    }
    expect(offenders, 'import the type instead (`import type`), or validate in words: the real bundle has no zod').toEqual([]);
  });
});
