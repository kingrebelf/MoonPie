/**
 * A small BM25F index (docs/MEMORY-SEARCH.md): documents with weighted fields, an inverted index per field, Okapi
 * BM25 term saturation and length normalisation per field. Used for memory search (`search.ts`, built per search
 * over a few hundred memories) and for the desktop's past-session recall (`recall.ts`, built lazily, thousands of
 * message chunks). No dependencies, no stemming: a query word also matches longer words that start with it
 * ("deploy" finds "deployment"), at a lower weight.
 */

/** Accents folded, lower case. */
export function foldText(text: string): string {
  return text.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

/** The words of a text as the index sees them: folded, split on anything but letters, digits and `_`. */
export function tokenize(text: string): string[] {
  return foldText(text)
    .split(/[^a-z0-9_]+/)
    .filter((w) => w.length >= 1);
}

export interface Bm25Options {
  /** Weight of each field, in the order documents give them. */
  weights: readonly number[];
  /** Term saturation. Default 1.2. */
  k1?: number;
  /** Length normalisation. Default 0.75. */
  b?: number;
  /** Weight of a word that only starts with the query word. Default 0.6; 0 turns prefix matching off. */
  prefixWeight?: number;
}

interface Posting {
  doc: number;
  /** Term frequency per field. */
  tf: number[];
}

/** An inverted BM25F index over documents of `weights.length` fields each. Documents can be added and removed. */
export class Bm25Index<K = number> {
  private readonly k1: number;
  private readonly b: number;
  private readonly prefixWeight: number;
  private readonly fields: number;
  /** term -> doc slot -> per-field tf */
  private readonly postings = new Map<string, Map<number, Posting>>();
  /** doc slot -> per-field lengths (null when removed) */
  private readonly lengths: (number[] | null)[] = [];
  private readonly terms: (string[] | null)[] = [];
  private readonly keys: (K | null)[] = [];
  private readonly slotOf = new Map<K, number>();
  private readonly totalLength: number[];
  private live = 0;

  constructor(private readonly options: Bm25Options) {
    this.k1 = options.k1 ?? 1.2;
    this.b = options.b ?? 0.75;
    this.prefixWeight = options.prefixWeight ?? 0.6;
    this.fields = options.weights.length;
    this.totalLength = new Array(this.fields).fill(0);
  }

  get size(): number {
    return this.live;
  }

  has(key: K): boolean {
    return this.slotOf.has(key);
  }

  /** Add (or replace) a document. `fields` are its texts in the order of `weights`. */
  add(key: K, fields: readonly string[]): void {
    if (this.slotOf.has(key)) this.remove(key);
    const slot = this.keys.length;
    const lens: number[] = [];
    const seen = new Set<string>();
    for (let f = 0; f < this.fields; f++) {
      const words = tokenize(fields[f] ?? '');
      lens.push(words.length);
      this.totalLength[f]! += words.length;
      for (const w of words) {
        let docs = this.postings.get(w);
        if (!docs) this.postings.set(w, (docs = new Map()));
        let p = docs.get(slot);
        if (!p) docs.set(slot, (p = { doc: slot, tf: new Array(this.fields).fill(0) }));
        p.tf[f]!++;
        seen.add(w);
      }
    }
    this.keys.push(key);
    this.lengths.push(lens);
    this.terms.push([...seen]);
    this.slotOf.set(key, slot);
    this.live++;
  }

  remove(key: K): boolean {
    const slot = this.slotOf.get(key);
    if (slot === undefined) return false;
    for (const w of this.terms[slot] ?? []) {
      const docs = this.postings.get(w);
      docs?.delete(slot);
      if (docs && docs.size === 0) this.postings.delete(w);
    }
    const lens = this.lengths[slot] ?? [];
    for (let f = 0; f < this.fields; f++) this.totalLength[f]! -= lens[f] ?? 0;
    this.lengths[slot] = null;
    this.terms[slot] = null;
    this.keys[slot] = null;
    this.slotOf.delete(key);
    this.live--;
    return true;
  }

  /** Index words a query word stands for: itself (weight 1) and, for words of 3+ characters, longer words starting with it. */
  private expand(term: string): [string, number][] {
    const out: [string, number][] = [];
    if (this.postings.has(term)) out.push([term, 1]);
    if (this.prefixWeight > 0 && term.length >= 3) {
      for (const w of this.postings.keys()) if (w.length > term.length && w.startsWith(term)) out.push([w, this.prefixWeight]);
    }
    return out;
  }

  /**
   * Score every document that has at least one of `terms` (already folded query words). Returns key, BM25F score
   * and the terms it matched; unsorted. `filter` skips documents before they are scored.
   */
  score(terms: readonly string[], filter?: (key: K) => boolean): { key: K; score: number; matched: string[] }[] {
    if (this.live === 0 || terms.length === 0) return [];
    const avg = this.totalLength.map((t) => Math.max(1, t / this.live));
    const acc = new Map<number, { score: number; matched: string[] }>();
    const w = this.options.weights;
    for (const term of terms) {
      // Pseudo term frequency per document over all fields, each normalised by that field's length.
      const tfDoc = new Map<number, number>();
      for (const [word, weight] of this.expand(term)) {
        for (const p of this.postings.get(word)!.values()) {
          const key = this.keys[p.doc];
          if (key === null || key === undefined) continue;
          if (filter && !filter(key)) continue;
          const lens = this.lengths[p.doc]!;
          let tf = 0;
          for (let f = 0; f < this.fields; f++) {
            if (!p.tf[f]) continue;
            tf += (w[f]! * weight * p.tf[f]!) / (1 - this.b + (this.b * lens[f]!) / avg[f]!);
          }
          tfDoc.set(p.doc, (tfDoc.get(p.doc) ?? 0) + tf);
        }
      }
      if (tfDoc.size === 0) continue;
      const idf = Math.log(1 + (this.live - tfDoc.size + 0.5) / (tfDoc.size + 0.5));
      for (const [doc, tf] of tfDoc) {
        const s = (idf * tf * (this.k1 + 1)) / (tf + this.k1);
        const a = acc.get(doc);
        if (a) {
          a.score += s;
          a.matched.push(term);
        } else acc.set(doc, { score: s, matched: [term] });
      }
    }
    const out: { key: K; score: number; matched: string[] }[] = [];
    for (const [doc, a] of acc) out.push({ key: this.keys[doc] as K, ...a });
    return out;
  }
}
