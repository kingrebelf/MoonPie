import { parseFrontmatter, stringifyFrontmatter } from '../util/frontmatter.js';
import type { SimpleFs } from '../util/fsx.js';
import { fuseWithEmbeddings, type EmbeddingSearch } from './embeddings.js';
import { memoryScorer, searchRecords, searchTerms, snippetFor, type MemorySearchHit } from './search.js';

export type MemoryScope = 'global' | 'project';
export const MEMORY_TYPES = ['user', 'feedback', 'project', 'reference'] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];

export interface MemoryEntry {
  scope: MemoryScope;
  name: string;
  description: string;
  type: MemoryType;
  /** File name inside the scope directory. */
  file: string;
  /** When the memory was last written (ISO 8601, `updated` in the frontmatter); absent on hand-written files. */
  updated?: string;
  /** Optional `valid_until` (ISO 8601): after it the memory is old (left out of the index and of plain searches). */
  validUntil?: string;
  /** Optional `superseded_by`: the name of the memory that replaced this one. The memory is then old. */
  supersededBy?: string;
}

/** Fields a write may set, besides the body. */
export interface MemoryInput {
  name: string;
  description: string;
  type?: string;
  content: string;
  updated?: string;
  /** ISO 8601 date or time; '' or absent: no end. */
  validUntil?: string;
  /** Name of the newer memory; '' or absent: current. */
  supersededBy?: string;
}

/** Whether a memory is current: not superseded and not past its `valid_until`. */
export function isCurrentMemory(entry: Pick<MemoryEntry, 'validUntil' | 'supersededBy'>, now: number = Date.now()): boolean {
  if (entry.supersededBy) return false;
  if (entry.validUntil) {
    const t = Date.parse(entry.validUntil);
    if (Number.isFinite(t) && t <= now) return false;
  }
  return true;
}

export interface MemoryRecord extends MemoryEntry {
  content: string;
}

export interface MemoryLocation {
  fs: SimpleFs;
  dir: string;
}

export interface MemoryStoreOptions {
  /** `<dataDir>/memory` on the harness host. */
  global?: MemoryLocation;
  /** `<workspace>/.moonpie/memory` inside the environment. */
  project?: MemoryLocation;
  /** Max characters of each index injected into the system prompt. Default 6000. */
  maxIndexChars?: number;
  /** Optional embedding search fused with BM25 (MEM-03 step 2, embeddings.ts). Absent: keywords only. */
  embeddings?: EmbeddingSearch;
}

export const MEMORY_INDEX_FILE = 'MEMORY.md';

export function memorySlug(name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');
  return slug || 'memory';
}

/** A valid timestamp as ISO 8601, or undefined. */
function normalizeUpdated(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

/** How much a memory type matters when the index has to leave some out. */
const TYPE_WEIGHT: Record<MemoryType, number> = { feedback: 3, user: 2.5, project: 1.5, reference: 1 };

function normalizeType(type: string | undefined): MemoryType {
  const t = (type ?? '').toLowerCase().trim();
  return (MEMORY_TYPES as readonly string[]).includes(t) ? (t as MemoryType) : 'project';
}

/**
 * File-based memory. Each memory is a markdown file with frontmatter
 * (name, description, type); `MEMORY.md` is a generated one-line-per-memory
 * index that is injected into the system prompt.
 */
export class MemoryStore {
  private readonly maxIndexChars: number;
  constructor(private readonly options: MemoryStoreOptions) {
    this.maxIndexChars = options.maxIndexChars ?? 6000;
  }

  scopes(): MemoryScope[] {
    return (['global', 'project'] as const).filter((s) => !!this.options[s]);
  }

  private loc(scope: MemoryScope): MemoryLocation {
    const loc = this.options[scope];
    if (!loc) throw new Error(`Memory scope "${scope}" is not configured. Available: ${this.scopes().join(', ') || 'none'}`);
    return loc;
  }

  async list(scope?: MemoryScope): Promise<MemoryEntry[]> {
    const out: MemoryEntry[] = [];
    for (const s of scope ? [scope] : this.scopes()) {
      const { fs, dir } = this.loc(s);
      const files = (await fs.list(dir)).filter((e) => !e.isDir && e.name.endsWith('.md') && e.name !== MEMORY_INDEX_FILE);
      for (const f of files.sort((a, b) => a.name.localeCompare(b.name))) {
        const text = await fs.readText(fs.join(dir, f.name));
        if (text === null) continue;
        const { data } = parseFrontmatter(text);
        const updated = normalizeUpdated(data.updated);
        const validUntil = normalizeUpdated(data.valid_until);
        const supersededBy = (data.superseded_by ?? '').trim();
        out.push({
          scope: s,
          name: data.name || f.name.replace(/\.md$/, ''),
          description: data.description ?? '',
          type: normalizeType(data.type),
          file: f.name,
          ...(updated ? { updated } : {}),
          ...(validUntil ? { validUntil } : {}),
          ...(supersededBy ? { supersededBy } : {}),
        });
      }
    }
    return out;
  }

  private async find(scope: MemoryScope, name: string): Promise<MemoryEntry | null> {
    const entries = await this.list(scope);
    const slug = memorySlug(name);
    return entries.find((e) => e.name === name) ?? entries.find((e) => e.file === `${slug}.md` || memorySlug(e.name) === slug) ?? null;
  }

  async read(scope: MemoryScope, name: string): Promise<MemoryRecord | null> {
    const entry = await this.find(scope, name);
    if (!entry) return null;
    const { fs, dir } = this.loc(scope);
    const text = await fs.readText(fs.join(dir, entry.file));
    if (text === null) return null;
    return { ...entry, content: parseFrontmatter(text).body.trim() };
  }

  /**
   * Create or replace a memory. `updated` keeps a given time (sync uses it); by default it is now. `reindex: false`
   * leaves MEMORY.md as it is (bulk imports write many, then call `rebuildIndex` once).
   */
  async write(scope: MemoryScope, input: MemoryInput, options: { reindex?: boolean } = {}): Promise<MemoryEntry> {
    const name = input.name.trim();
    if (!name) throw new Error('Memory name must not be empty');
    const { fs, dir } = this.loc(scope);
    const existing = await this.find(scope, name);
    const file = existing?.file ?? `${memorySlug(name)}.md`;
    const updated = normalizeUpdated(input.updated) ?? new Date().toISOString();
    const validUntil = normalizeUpdated(input.validUntil);
    const supersededBy = (input.supersededBy ?? '').replace(/\s+/g, ' ').trim();
    const entry: MemoryEntry = {
      scope, name, description: input.description.replace(/\s+/g, ' ').trim(), type: normalizeType(input.type), file, updated,
      ...(validUntil ? { validUntil } : {}),
      ...(supersededBy ? { supersededBy } : {}),
    };
    // The two optional fields are written only when set, so a file without them stays as it always was.
    const front: Record<string, string> = { name: entry.name, description: entry.description, type: entry.type, updated };
    if (validUntil) front.valid_until = validUntil;
    if (supersededBy) front.superseded_by = supersededBy;
    await fs.mkdirp(dir);
    await fs.writeText(fs.join(dir, file), stringifyFrontmatter(front, input.content.trim() + '\n'));
    if (options.reindex !== false) await this.rebuildIndex(scope);
    return entry;
  }

  /**
   * Save many memories at once (imports, docs/MEMORY-IMPORT-EXPORT.md), rebuilding MEMORY.md once at the end. A name
   * that clashes with a saved memory (same name or same file name) is renamed `<name> (import N)`, replaces it, or is
   * skipped, as `onConflict` says. New memories beyond `limit` (the total a scope may hold) are skipped.
   */
  async importMany(
    scope: MemoryScope,
    items: readonly MemoryInput[],
    options: { onConflict: 'rename' | 'replace' | 'skip'; limit: number },
  ): Promise<{ created: string[]; replaced: string[]; skipped: { name: string; reason: string }[] }> {
    const out = { created: [] as string[], replaced: [] as string[], skipped: [] as { name: string; reason: string }[] };
    const existing = await this.list(scope);
    const taken = new Set(existing.flatMap((e) => [e.name.toLowerCase(), memorySlug(e.name)]));
    const clashes = (n: string) => taken.has(n.toLowerCase()) || taken.has(memorySlug(n));
    let count = existing.length;
    try {
      for (const item of items) {
        let name = item.name.trim();
        if (!name) continue;
        const clash = clashes(name);
        if (clash && options.onConflict === 'skip') {
          out.skipped.push({ name, reason: 'a memory of that name exists' });
          continue;
        }
        if (clash && options.onConflict === 'rename') {
          // Short enough that the number lands inside the 60-character file name too.
          const base = name.slice(0, 40).trim();
          for (let n = 2; clashes(name) && n < 100_000; n++) name = `${base} (import ${n})`;
        }
        const replacing = clash && options.onConflict === 'replace';
        if (!replacing && count >= options.limit) {
          out.skipped.push({ name, reason: `the limit of ${options.limit} memories is reached` });
          continue;
        }
        const entry = await this.write(scope, { ...item, name }, { reindex: false });
        if (replacing) out.replaced.push(entry.name);
        else {
          out.created.push(entry.name);
          count++;
        }
        taken.add(entry.name.toLowerCase());
        taken.add(memorySlug(entry.name));
      }
    } finally {
      await this.rebuildIndex(scope);
    }
    return out;
  }

  /**
   * Change fields of an existing memory; `append` adds to the body instead of replacing it. `validUntil` and
   * `supersededBy` are kept unless given ('' clears them).
   */
  async update(scope: MemoryScope, name: string, patch: { description?: string; type?: string; content?: string; append?: string; validUntil?: string; supersededBy?: string }): Promise<MemoryEntry> {
    const current = await this.read(scope, name);
    if (!current) throw new Error(`No memory named "${name}" in scope ${scope}`);
    let content = patch.content ?? current.content;
    if (patch.append) content = `${content.trimEnd()}\n${patch.append.trim()}`;
    return this.write(scope, {
      name: current.name,
      description: patch.description ?? current.description,
      type: patch.type ?? current.type,
      content,
      validUntil: patch.validUntil ?? current.validUntil,
      supersededBy: patch.supersededBy ?? current.supersededBy,
    });
  }

  /** Every memory of a scope (or of all scopes) with its body. */
  async records(scope?: MemoryScope): Promise<MemoryRecord[]> {
    const out: MemoryRecord[] = [];
    for (const entry of await this.list(scope)) {
      const { fs, dir } = this.loc(entry.scope);
      const text = await fs.readText(fs.join(dir, entry.file));
      if (text === null) continue;
      out.push({ ...entry, content: parseFrontmatter(text).body.trim() });
    }
    return out;
  }

  /**
   * Keyword search over names, descriptions, types and bodies, best match first (search.ts). An empty query finds
   * nothing. Old memories (superseded or past `valid_until`) are left out unless `includeOld`; then they are marked.
   */
  async search(query: string, options: { scope?: MemoryScope; limit?: number; includeOld?: boolean } = {}): Promise<MemorySearchHit[]> {
    if (!searchTerms(query).length) return [];
    const now = Date.now();
    const all = await this.records(options.scope);
    const records = options.includeOld ? all : all.filter((r) => isCurrentMemory(r, now));
    const isOld = (r: MemoryRecord) => !isCurrentMemory(r, now);
    const limit = options.limit ?? 20;
    const emb = this.options.embeddings;
    if (!emb || records.length === 0) return searchRecords(records, query, limit, { isOld });
    const keyword = searchRecords(records, query, records.length, { isOld });
    try {
      const byKey = new Map(keyword.map((h) => [`${h.scope}/${h.file}`, h]));
      const fused = await fuseWithEmbeddings(query, records.map((r) => ({ score: byKey.get(`${r.scope}/${r.file}`)?.score ?? 0, text: `${r.name}. ${r.description}\n${r.content}` })), emb);
      const hits: MemorySearchHit[] = [];
      records.forEach((r, i) => {
        const score = fused[i];
        if (score === null || score === undefined) return;
        const hit = byKey.get(`${r.scope}/${r.file}`);
        hits.push({
          ...(hit ?? {
            scope: r.scope, name: r.name, description: r.description, type: r.type, file: r.file,
            ...(r.updated ? { updated: r.updated } : {}),
            ...(isOld(r) ? { old: true } : {}),
            matched: [],
            snippet: snippetFor(r.content, searchTerms(r.content).slice(0, 1)),
          }),
          score: Math.round(score * 1000) / 1000,
        });
      });
      hits.sort((a, b) => b.score - a.score || (b.updated ?? '').localeCompare(a.updated ?? '') || a.name.localeCompare(b.name));
      return hits.slice(0, Math.max(1, limit));
    } catch {
      // The embedding model is not loaded or failed: keywords alone.
      return keyword.slice(0, Math.max(1, limit));
    }
  }

  /**
   * Current memories of `scope` that look like the same fact as `candidate` (a near-duplicate warning before a save):
   * searched with the candidate's name and description, kept when their score is at least `threshold` of the score
   * the candidate itself would get (BM25 scores have no fixed scale) and they share most of the words. The memory of
   * the same name is never listed (writing it replaces it).
   */
  async similar(scope: MemoryScope, candidate: { name: string; description: string; content: string }, options: { limit?: number; threshold?: number } = {}): Promise<MemorySearchHit[]> {
    const query = `${candidate.name} ${candidate.description}`;
    const terms = searchTerms(query);
    if (terms.length === 0) return [];
    const now = Date.now();
    const slug = memorySlug(candidate.name);
    const others = (await this.records(scope)).filter((r) => isCurrentMemory(r, now) && memorySlug(r.name) !== slug && r.name !== candidate.name);
    if (others.length === 0) return [];
    const self: MemoryRecord = { scope, name: candidate.name, description: candidate.description, type: 'project', file: '', content: candidate.content };
    const score = memoryScorer([...others, self]);
    const selfScore = score(others.length, terms, query).score;
    if (selfScore <= 0) return [];
    const threshold = options.threshold ?? 0.5;
    const minWords = Math.max(1, Math.ceil(terms.length * 0.6));
    return searchRecords(others, query, options.limit ?? 3)
      .filter((h) => h.matched.length >= minWords)
      .filter((h) => {
        const i = others.findIndex((r) => r.file === h.file);
        return i >= 0 && score(i, terms, query).score >= threshold * selfScore;
      });
  }

  async delete(scope: MemoryScope, name: string): Promise<boolean> {
    const entry = await this.find(scope, name);
    if (!entry) return false;
    const { fs, dir } = this.loc(scope);
    await fs.remove(fs.join(dir, entry.file));
    await this.rebuildIndex(scope);
    return true;
  }

  /** Regenerate MEMORY.md from the memory files (the files are the source of truth). */
  async rebuildIndex(scope: MemoryScope): Promise<string> {
    const { fs, dir } = this.loc(scope);
    const now = Date.now();
    // Only current memories: superseded and expired ones stay as files (search with includeOld finds them).
    const entries = (await this.list(scope)).filter((e) => isCurrentMemory(e, now));
    const lines = entries.map((e) => `- [${e.name}](${e.file}) (${e.type}${e.validUntil ? `, until ${e.validUntil.slice(0, 10)}` : ''}) — ${e.description || 'no description'}`);
    const text = lines.length ? lines.join('\n') + '\n' : '';
    if (lines.length > 0 || (await fs.exists(fs.join(dir, MEMORY_INDEX_FILE)))) await fs.writeText(fs.join(dir, MEMORY_INDEX_FILE), text);
    return text;
  }

  /**
   * Text of both indexes for the system prompt; empty string when there are no memories. An index that fits in
   * `maxIndexChars` is given as it is. A larger one is ranked, most relevant first: memories that share words with
   * `hint` (the user's first message), then feedback and user memories, then the most recently updated; the rest
   * is left out with a note telling the agent to search.
   */
  async indexForPrompt(hint = ''): Promise<string> {
    const sections: string[] = [];
    for (const scope of this.scopes()) {
      const { fs, dir } = this.loc(scope);
      let text: string | null = null;
      try {
        text = await fs.readText(fs.join(dir, MEMORY_INDEX_FILE));
        if (text === null) text = await this.rebuildIndex(scope);
      } catch {
        text = null;
      }
      if (!text || !text.trim()) continue;
      // A memory with `valid_until` carries "until <date>" in its line; one that has run out since the index was
      // written is dropped here (the next write rebuilds the file).
      let body = dropExpiredLines(text).trim();
      if (!body) continue;
      if (body.length > this.maxIndexChars) {
        const cut = body;
        body = await this.rankedIndex(scope, hint).catch(() => cut.slice(0, this.maxIndexChars) + '\n[... index truncated; use the memory tool with action "search" or "list" ...]');
      }
      sections.push(`### ${scope === 'global' ? 'Global memory (all projects)' : 'Project memory'}\n${body}`);
    }
    return sections.join('\n\n');
  }

  /** The index of one scope cut to `maxIndexChars`, most relevant memories first. */
  private async rankedIndex(scope: MemoryScope, hint: string): Promise<string> {
    const now = Date.now();
    const records = (await this.records(scope)).filter((r) => isCurrentMemory(r, now));
    const terms = searchTerms(hint);
    const score = memoryScorer(records);
    const dated = records.filter((r) => r.updated).sort((a, b) => b.updated!.localeCompare(a.updated!));
    const ageRank = new Map(dated.map((r, i) => [r.file, i]));
    const scored = records.map((r, i) => ({ r, relevance: terms.length ? score(i, terms, hint).score : 0 }));
    const best = Math.max(0, ...scored.map((s) => s.relevance));
    const ranked = scored
      .map(({ r, relevance }) => {
        const age = ageRank.get(r.file);
        const recency = age === undefined ? 0 : 2 * (1 - age / Math.max(1, dated.length));
        // Any relevant memory outranks every other one; among them, the better match first.
        const rel = relevance > 0 ? 4 + (4 * relevance) / best : 0;
        return { r, relevance, rank: rel + TYPE_WEIGHT[r.type] + recency };
      })
      .sort((a, b) => b.rank - a.rank || a.r.name.localeCompare(b.r.name));
    const lines: string[] = [];
    let used = 0;
    const budget = Math.max(0, this.maxIndexChars - 140);
    for (const { r, relevance } of ranked) {
      const line = `- [${r.name}](${r.file}) (${r.type}${r.validUntil ? `, until ${r.validUntil.slice(0, 10)}` : ''})${relevance > 0 ? ' [relevant]' : ''} — ${r.description || 'no description'}`;
      if (used + line.length + 1 > budget) continue;
      lines.push(line);
      used += line.length + 1;
    }
    const hidden = records.length - lines.length;
    if (hidden > 0) lines.push(`[... index truncated: ${hidden} more ${hidden === 1 ? 'memory' : 'memories'} not shown (most relevant first); use the memory tool with action "search" to find others ...]`);
    return lines.join('\n');
  }
}

/** MEMORY.md without the lines of memories whose "until <date>" has passed. */
function dropExpiredLines(text: string, now: number = Date.now()): string {
  return text
    .split('\n')
    .filter((line) => {
      const m = /^- \[.*?\]\(.*?\) \([a-z]+, until (\d{4}-\d{2}-\d{2})\)/.exec(line);
      if (!m) return true;
      // The line keeps only the date: the memory is dropped once that whole day is over (UTC).
      return Date.parse(`${m[1]}T23:59:59.999Z`) > now;
    })
    .join('\n');
}
