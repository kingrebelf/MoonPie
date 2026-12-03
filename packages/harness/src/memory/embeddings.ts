/**
 * Optional embedding search (MEM-03 step 2, docs/MEMORY-RECALL.md): keyword (BM25) scores are fused with the cosine
 * similarity of embeddings, `score = bm25 / max_bm25 + weight * cosine`, so a query can find a memory that uses
 * other words ("database" finds "PostgreSQL"). Off unless the host gives an `Embedder`; the server's is its own
 * `/v1/embeddings` gateway with a local model, never an outside service. Any failure falls back to keywords only.
 */
import { createHash } from 'node:crypto';

export interface Embedder {
  /** The model id: cached vectors are kept per embedder. */
  readonly id: string;
  /** One vector per text, in order. */
  embed(texts: string[], signal?: AbortSignal): Promise<number[][]>;
}

export interface EmbeddingSearch {
  embedder: Embedder;
  /** Weight of the cosine similarity. Default 0.6. */
  weight?: number;
  /** A document with no keyword match is kept only when its cosine similarity is at least this. Default 0.5. */
  minCosine?: number;
}

/** An embedder over an OpenAI-compatible `POST <baseUrl>/embeddings`. */
export function createHttpEmbedder(options: { baseUrl: string; model: string; apiKey?: string; fetch?: typeof fetch; batch?: number }): Embedder {
  const doFetch = options.fetch ?? fetch;
  const batch = Math.max(1, options.batch ?? 32);
  const url = `${options.baseUrl.replace(/\/+$/, '')}/embeddings`;
  return {
    id: options.model,
    async embed(texts, signal) {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += batch) {
        const res = await doFetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}) },
          body: JSON.stringify({ model: options.model, input: texts.slice(i, i + batch) }),
          ...(signal ? { signal } : {}),
        });
        if (!res.ok) throw new Error(`embeddings answered ${res.status}`);
        const json = (await res.json()) as { data?: { index?: number; embedding?: number[] }[] };
        const data = [...(json.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
        if (data.length !== Math.min(batch, texts.length - i)) throw new Error('embeddings returned the wrong number of vectors');
        for (const d of data) {
          if (!Array.isArray(d.embedding)) throw new Error('embeddings returned no vector');
          out.push(d.embedding);
        }
      }
      return out;
    },
  };
}

export function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

/** Vectors of texts already embedded, per embedder, so a memory is embedded once per process (and again when it changes). */
const caches = new WeakMap<Embedder, Map<string, number[]>>();
const MAX_CACHED = 20_000;

export async function embedCached(embedder: Embedder, texts: string[], signal?: AbortSignal): Promise<number[][]> {
  let cache = caches.get(embedder);
  if (!cache) caches.set(embedder, (cache = new Map()));
  const keys = texts.map((t) => createHash('sha1').update(t).digest('hex'));
  const missing = [...new Set(keys.filter((k) => !cache!.has(k)))];
  if (missing.length) {
    const byKey = new Map(keys.map((k, i) => [k, texts[i]!]));
    const vectors = await embedder.embed(missing.map((k) => byKey.get(k)!), signal);
    if (cache.size + missing.length > MAX_CACHED) cache.clear();
    missing.forEach((k, i) => cache!.set(k, vectors[i]!));
  }
  return keys.map((k) => cache!.get(k)!);
}

/**
 * Fuse keyword scores with embedding similarity. `items` are all candidates with their keyword score (0 = no
 * keyword match) and the text to embed. Returns the fused score per item, or null for an item to drop (no keyword
 * match and too little similarity).
 */
export async function fuseWithEmbeddings(query: string, items: readonly { score: number; text: string }[], search: EmbeddingSearch, signal?: AbortSignal): Promise<(number | null)[]> {
  if (items.length === 0) return [];
  const [q, ...docs] = await embedCached(search.embedder, [query, ...items.map((i) => i.text.slice(0, 4000))], signal);
  const max = Math.max(0, ...items.map((i) => i.score));
  const w = search.weight ?? 0.6;
  const min = search.minCosine ?? 0.5;
  return items.map((item, i) => {
    const sim = cosine(q!, docs[i]!);
    if (item.score <= 0 && sim < min) return null;
    return (max > 0 ? item.score / max : 0) + w * sim;
  });
}
