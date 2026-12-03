/**
 * Keyword search over memories: BM25F (`bm25.ts`) over four fields: name (weighted most), description, type and
 * body. Rare words count more than common ones, a word repeated in a long body counts less than in a short one,
 * memories with every query word are preferred, and the whole phrase appearing gives a bonus. Built per search:
 * fast enough for the few hundred files a memory folder holds.
 */
import { Bm25Index, foldText } from './bm25.js';
import type { MemoryRecord, MemoryType } from './store.js';

export interface MemorySearchHit {
  scope: MemoryRecord['scope'];
  name: string;
  description: string;
  type: MemoryType;
  file: string;
  updated?: string;
  /** Set when the memory is no longer current (superseded or past `valid_until`); only with `includeOld`. */
  old?: boolean;
  /** Higher is better; only comparable within one search. */
  score: number;
  /** The query words this memory contains. */
  matched: string[];
  /** A short piece of the body around the first match ('' when only the name or description matched). */
  snippet: string;
}

/** Words too common to tell memories apart. */
const STOP = new Set(['a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'do', 'for', 'from', 'how', 'i', 'in', 'is', 'it', 'me', 'my', 'of', 'on', 'or', 'the', 'this', 'to', 'we', 'what', 'when', 'where', 'which', 'with', 'you']);

/** Lower-case words of at least two characters, accents folded, stop words dropped (unless that leaves nothing). */
export function searchTerms(query: string): string[] {
  const words = fold(query)
    .split(/[^a-z0-9_]+/)
    .filter((w) => w.length >= 2);
  const useful = words.filter((w) => !STOP.has(w));
  return [...new Set(useful.length ? useful : words)].slice(0, 24);
}

const fold = foldText;

/** Field weights: name, description, type, body. The name counts most (the old "name boost"). */
const FIELD_WEIGHTS = [5, 2.5, 1.5, 1] as const;

type Scorable = Pick<MemoryRecord, 'name' | 'description' | 'type' | 'content'>;

/** BM25F scorer over a set of memories; `score(i, ...)` scores the i-th. */
export function memoryScorer(records: readonly Scorable[]): (index: number, terms: string[], phrase?: string) => { score: number; matched: string[] } {
  const index = new Bm25Index<number>({ weights: FIELD_WEIGHTS });
  records.forEach((r, i) => index.add(i, [r.name, r.description, r.type, r.content]));
  let cachedTerms = '';
  let cached = new Map<number, { score: number; matched: string[] }>();
  return (i, terms, phrase = '') => {
    const key = terms.join('\u0000');
    if (key !== cachedTerms) {
      cachedTerms = key;
      cached = new Map(index.score(terms).map((h) => [h.key, h]));
    }
    const hit = cached.get(i);
    if (!hit || terms.length === 0) return { score: 0, matched: [] };
    return finish(records[i]!, hit.score, terms.filter((t) => hit.matched.includes(t)), terms, phrase);
  };
}

/** Coverage and phrase adjustments on a raw BM25F score. */
function finish(rec: Scorable, raw: number, matched: string[], terms: string[], phrase: string): { score: number; matched: string[] } {
  if (matched.length === 0) return { score: 0, matched };
  // Memories with every word beat ones with a few of them.
  let score = raw * (0.5 + 0.5 * (matched.length / terms.length));
  const p = fold(phrase).trim().replace(/\s+/g, ' ');
  if (p.length >= 3 && p.includes(' ')) {
    if (fold(rec.name).includes(p)) score *= 1.6;
    else if (fold(rec.description).includes(p)) score *= 1.35;
    else if (fold(rec.content).includes(p)) score *= 1.15;
  }
  return { score: Math.round(score * 1000) / 1000, matched };
}

/**
 * Score one memory on its own for the given terms; 0 means no match. Without the other memories there is no word
 * rarity, so prefer `searchRecords` (or `memoryScorer`) to rank several.
 */
export function scoreMemory(rec: Scorable, terms: string[], phrase = ''): { score: number; matched: string[] } {
  if (terms.length === 0) return { score: 0, matched: [] };
  return memoryScorer([rec])(0, terms, phrase);
}

/** A one-line piece of the body around the first matched term, at most `max` characters. */
export function snippetFor(content: string, terms: string[], max = 160): string {
  const flat = content.replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  const lower = fold(flat);
  let at = -1;
  for (const t of terms) {
    const i = lower.indexOf(t);
    if (i !== -1 && (at === -1 || i < at)) at = i;
  }
  if (at === -1) return '';
  const start = Math.max(0, at - Math.floor(max / 3));
  const end = Math.min(flat.length, start + max);
  return `${start > 0 ? '…' : ''}${flat.slice(start, end).trim()}${end < flat.length ? '…' : ''}`;
}

/** Rank records for a query: best score first, then the most recently updated, then by name. */
export function searchRecords(records: MemoryRecord[], query: string, limit = 20, options: { isOld?: (rec: MemoryRecord) => boolean } = {}): MemorySearchHit[] {
  const terms = searchTerms(query);
  const hits: MemorySearchHit[] = [];
  const score = memoryScorer(records);
  records.forEach((rec, i) => {
    const { score: s, matched } = score(i, terms, query);
    if (s <= 0) return;
    hits.push({
      scope: rec.scope,
      name: rec.name,
      description: rec.description,
      type: rec.type,
      file: rec.file,
      ...(rec.updated ? { updated: rec.updated } : {}),
      ...(options.isOld?.(rec) ? { old: true } : {}),
      score: s,
      matched,
      snippet: snippetFor(rec.content, matched),
    });
  });
  hits.sort((a, b) => b.score - a.score || (b.updated ?? '').localeCompare(a.updated ?? '') || a.name.localeCompare(b.name));
  return hits.slice(0, Math.max(1, limit));
}
