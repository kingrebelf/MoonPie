/**
 * Find inside a transcript (UI-F06): chat, agent sessions on the web, and desktop sessions. The pages turn their rows
 * into `FindEntry`s (one per turn or message, keyed by the id the row carries as `data-find-id`); this module says
 * which rows match a query and a filter. Browser find still works on the page: this adds jump-to-turn and filtering by
 * who wrote it, by tool and by file.
 */

export type FindRole = 'user' | 'assistant' | 'tool' | 'notice';

export interface FindEntry {
  /** The row's `data-find-id`. */
  id: string;
  role: FindRole;
  /** Everything searchable in the row: message text, thinking, tool names, arguments and output. */
  text: string;
  /** Tools the row called (an agent turn holds several). */
  tools?: readonly string[];
  /** Files the row's tools read or changed. */
  files?: readonly string[];
}

export type FindScope = 'all' | 'user' | 'assistant' | 'tool';

export interface FindFilter {
  query: string;
  scope: FindScope;
  /** Only rows that called this tool. */
  tool: string | null;
  /** Only rows that touched this file. */
  file: string | null;
}

export const EMPTY_FILTER: FindFilter = { query: '', scope: 'all', tool: null, file: null };

/** True when the filter narrows anything down (an empty find bar matches nothing, so nothing is dimmed). */
export const isActive = (f: FindFilter): boolean => f.query.trim() !== '' || f.scope !== 'all' || f.tool !== null || f.file !== null;

/** Lower-case words of the query; a row matches when it holds every one (in any order). */
export function terms(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

function inScope(e: FindEntry, scope: FindScope): boolean {
  if (scope === 'all') return true;
  // An agent turn is an answer that may hold tool calls: "Tool calls" finds turns that called any tool.
  if (scope === 'tool') return e.role === 'tool' || (e.tools?.length ?? 0) > 0;
  return e.role === scope;
}

/** The ids of the matching rows, in transcript order. */
export function findHits(entries: readonly FindEntry[], f: FindFilter): string[] {
  if (!isActive(f)) return [];
  const words = terms(f.query);
  const out: string[] = [];
  for (const e of entries) {
    if (!inScope(e, f.scope)) continue;
    if (f.tool !== null && !e.tools?.includes(f.tool)) continue;
    if (f.file !== null && !e.files?.includes(f.file)) continue;
    if (words.length) {
      const hay = e.text.toLowerCase();
      if (!words.every((w) => hay.includes(w))) continue;
    }
    out.push(e.id);
  }
  return out;
}

/** The tools and files used in the transcript, for the filter menus (most used first, then by name). */
export function facets(entries: readonly FindEntry[]): { tools: string[]; files: string[] } {
  const count = (pick: (e: FindEntry) => readonly string[] | undefined): string[] => {
    const n = new Map<string, number>();
    for (const e of entries) for (const v of new Set(pick(e) ?? [])) n.set(v, (n.get(v) ?? 0) + 1);
    return [...n.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([v]) => v);
  };
  return { tools: count((e) => e.tools), files: count((e) => e.files) };
}

/** The next hit from `current` (wraps around); the first one when `current` is not a hit. */
export function stepHit(hits: readonly string[], current: string | null, delta: 1 | -1): string | null {
  if (hits.length === 0) return null;
  const i = current === null ? -1 : hits.indexOf(current);
  if (i < 0) return delta === 1 ? hits[0]! : hits[hits.length - 1]!;
  return hits[(i + delta + hits.length) % hits.length]!;
}

const PATH_KEYS = ['path', 'file_path', 'filePath', 'file', 'filename', 'target', 'source', 'destination', 'dir', 'directory', 'cwd'];

/** The file paths in a tool call's arguments (`path`, `file_path`, `paths: [...]`, …). */
export function filesInArgs(args: unknown): string[] {
  if (!args || typeof args !== 'object') return [];
  const a = args as Record<string, unknown>;
  const out: string[] = [];
  for (const k of PATH_KEYS) {
    const v = a[k];
    if (typeof v === 'string' && v.trim() && v.length < 400) out.push(v.trim());
  }
  for (const k of ['paths', 'files']) {
    const v = a[k];
    if (Array.isArray(v)) for (const p of v) if (typeof p === 'string' && p.trim() && p.length < 400) out.push(p.trim());
  }
  return [...new Set(out)];
}

/** Searchable text of a tool call's arguments: the values, not the JSON punctuation. */
export function argsText(args: unknown): string {
  if (args === null || args === undefined) return '';
  if (typeof args === 'string') {
    try {
      return argsText(JSON.parse(args));
    } catch {
      return args;
    }
  }
  if (typeof args !== 'object') return String(args);
  return Object.values(args as Record<string, unknown>).map((v) => (typeof v === 'object' ? argsText(v) : String(v))).join(' ');
}
