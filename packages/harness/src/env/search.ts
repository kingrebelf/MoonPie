import picomatch from 'picomatch';
import type { PlatformPath } from 'node:path';
import type { DirEntry, GlobOptions, GlobResult, GrepMatch, GrepOptions, GrepResult } from './types.js';

export const DEFAULT_IGNORED_DIRS = ['.git', 'node_modules', '.venv', '__pycache__', '.hg', '.svn'];

/** The file-system subset the JS fallbacks need. */
export interface WalkFs {
  path: PlatformPath;
  readdir(path: string): Promise<DirEntry[]>;
  readFile(path: string): Promise<Uint8Array>;
}

export function looksBinary(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.length, 8192);
  if (n === 0) return false;
  let suspicious = 0;
  for (let i = 0; i < n; i++) {
    const b = bytes[i]!;
    if (b === 0) return true;
    if (b < 7 || (b > 14 && b < 32 && b !== 27)) suspicious++;
  }
  return suspicious / n > 0.3;
}

function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

/** Build a matcher for a glob relative to a base dir. Patterns without a slash match at any depth. */
export function globMatcher(pattern: string): (relPosixPath: string) => boolean {
  let pat = toPosix(pattern).replace(/^\.\//, '');
  const isMatch = picomatch(pat, { dot: true });
  const base = !pat.includes('/') ? picomatch(pat, { dot: true, matchBase: true }) : null;
  return (rel) => isMatch(rel) || (base ? base(rel) : false);
}

export async function* walkFiles(
  fs: WalkFs,
  root: string,
  opts: { signal?: AbortSignal; maxFiles?: number; ignoreDirs?: string[] } = {},
): AsyncGenerator<{ path: string; rel: string; entry: DirEntry }> {
  const ignore = new Set(opts.ignoreDirs ?? DEFAULT_IGNORED_DIRS);
  const maxFiles = opts.maxFiles ?? 50_000;
  let seen = 0;
  const stack: { dir: string; rel: string }[] = [{ dir: root, rel: '' }];
  while (stack.length > 0) {
    if (opts.signal?.aborted) return;
    const { dir, rel } = stack.pop()!;
    let entries: DirEntry[];
    try {
      entries = await fs.readdir(dir);
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? 1 : -1));
    for (const e of entries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      const childPath = fs.path.join(dir, e.name);
      if (e.type === 'dir') {
        if (ignore.has(e.name) || e.isSymlink) continue; // never follow directory symlinks
        stack.push({ dir: childPath, rel: childRel });
      } else if (e.type === 'file') {
        yield { path: childPath, rel: childRel, entry: e };
        if (++seen >= maxFiles) return;
      }
    }
  }
}

/** Glob implemented on top of readdir. Works in any environment. */
export async function jsGlob(fs: WalkFs, base: string, pattern: string, options: GlobOptions = {}): Promise<GlobResult> {
  const limit = options.limit ?? 1000;
  const match = globMatcher(pattern);
  const found: { path: string; mtime: number }[] = [];
  let truncated = false;
  for await (const f of walkFiles(fs, base, { signal: options.signal })) {
    if (!match(f.rel)) continue;
    found.push({ path: f.path, mtime: f.entry.mtimeMs ?? 0 });
    if (found.length > limit * 5) {
      truncated = true;
      break;
    }
  }
  found.sort((a, b) => b.mtime - a.mtime || (a.path < b.path ? -1 : 1));
  if (found.length > limit) truncated = true;
  return { paths: found.slice(0, limit).map((f) => f.path), truncated };
}

export function compileGrepRegex(pattern: string, ignoreCase?: boolean): RegExp {
  try {
    return new RegExp(pattern, ignoreCase ? 'i' : '');
  } catch (err) {
    throw new Error(`Invalid regular expression: ${(err as Error).message}`);
  }
}

/** Lines longer than this are never tested: a long line is where a slow pattern hurts most. */
export const MAX_GREP_LINE = 20_000;

/**
 * Finds the lines of one file that match: the indices (into `lines`) of the first `max` matching lines, in order.
 * The default runs the regex here; a server passes one that runs it off the event loop with a deadline.
 */
export type GrepLineMatcher = (text: string, lines: string[], max: number) => Promise<number[]>;

function inlineMatcher(re: RegExp): GrepLineMatcher {
  return async (_text, lines, max) => {
    const found: number[] = [];
    for (let i = 0; i < lines.length && found.length < max; i++) {
      const line = lines[i]!;
      if (line.length <= MAX_GREP_LINE && re.test(line)) found.push(i);
    }
    return found;
  };
}

/** Grep implemented on top of readdir/readFile. Works in any environment. */
export async function jsGrep(fs: WalkFs, target: string, targetIsFile: boolean, options: GrepOptions, matcher?: GrepLineMatcher): Promise<GrepResult> {
  const re = compileGrepRegex(options.pattern, options.ignoreCase);
  const matchLines = matcher ?? inlineMatcher(re);
  const limit = options.limit ?? 500;
  const context = Math.max(0, Math.min(options.context ?? 0, 20));
  const match = options.glob ? globMatcher(options.glob) : null;
  const matches: GrepMatch[] = [];
  let count = 0;
  let truncated = false;

  const searchFile = async (file: string) => {
    let bytes: Uint8Array;
    try {
      bytes = await fs.readFile(file);
    } catch {
      return;
    }
    if (bytes.length > 5_000_000 || looksBinary(bytes)) return;
    const text = Buffer.from(bytes).toString('utf8');
    const lines = text.split(/\r?\n/);
    // One more than still fits, so that reaching the limit is noticed.
    const hits = await matchLines(text, lines, limit - count + 1);
    const isHit = new Set(hits);
    let lastEmitted = -1;
    for (const i of hits) {
      if (count >= limit) {
        truncated = true;
        return;
      }
      count++;
      const from = Math.max(lastEmitted + 1, i - context);
      for (let j = from; j < i; j++) matches.push({ file, line: j + 1, text: clipLine(lines[j]!), isContext: true });
      matches.push({ file, line: i + 1, text: clipLine(lines[i]!) });
      lastEmitted = i;
      if (context > 0) {
        const to = Math.min(lines.length - 1, i + context);
        for (let j = i + 1; j <= to; j++) {
          if (isHit.has(j)) break; // the outer loop will emit it as a match
          matches.push({ file, line: j + 1, text: clipLine(lines[j]!), isContext: true });
          lastEmitted = j;
        }
      }
    }
  };

  if (targetIsFile) {
    await searchFile(target);
  } else {
    for await (const f of walkFiles(fs, target, { signal: options.signal })) {
      if (match && !match(f.rel)) continue;
      if ((f.entry.size ?? 0) > 5_000_000) continue;
      await searchFile(f.path);
      if (truncated) break;
    }
  }
  return { matches, truncated, engine: 'js' };
}

function clipLine(line: string): string {
  return line.length > 500 ? `${line.slice(0, 500)} [...]` : line;
}

/** ripgrep argv for a GrepOptions (target appended by the caller). */
export function ripgrepArgs(options: GrepOptions): string[] {
  const args = ['--json', '--hidden', '--glob', '!.git/', '--max-columns', '500', '--max-columns-preview'];
  if (options.ignoreCase) args.push('-i');
  if (options.context && options.context > 0) args.push('-C', String(Math.min(options.context, 20)));
  if (options.glob) args.push('--glob', options.glob);
  args.push('-e', options.pattern);
  return args;
}

/** Incremental parser for `rg --json` output. */
export class RipgrepJsonParser {
  readonly matches: GrepMatch[] = [];
  matchCount = 0;
  truncated = false;
  private buf = '';
  constructor(
    private readonly limit: number,
    private readonly resolvePath: (p: string) => string,
  ) {}

  /** Returns false once the limit is reached (caller should stop the process). */
  feed(chunk: string): boolean {
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) !== -1) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      if (!line) continue;
      let ev: any;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (ev.type !== 'match' && ev.type !== 'context') continue;
      const file = ev.data?.path?.text;
      const text = ev.data?.lines?.text;
      if (typeof file !== 'string' || typeof text !== 'string') continue;
      if (ev.type === 'match') {
        if (this.matchCount >= this.limit) {
          this.truncated = true;
          return false;
        }
        this.matchCount++;
      }
      this.matches.push({
        file: this.resolvePath(file),
        line: ev.data.line_number ?? 0,
        text: clipLine(text.replace(/\r?\n$/, '')),
        ...(ev.type === 'context' ? { isContext: true } : {}),
      });
    }
    return true;
  }
}

/** Parse `grep -n` style output (`file:line:text`). */
export function parseGrepOutput(output: string, limit: number, resolvePath: (p: string) => string): { matches: GrepMatch[]; truncated: boolean } {
  const matches: GrepMatch[] = [];
  let truncated = false;
  for (const line of output.split('\n')) {
    if (!line) continue;
    const m = /^(.*?):(\d+):(.*)$/.exec(line);
    if (!m) continue;
    if (matches.length >= limit) {
      truncated = true;
      break;
    }
    matches.push({ file: resolvePath(m[1]!), line: Number(m[2]), text: clipLine(m[3]!) });
  }
  return { matches, truncated };
}
