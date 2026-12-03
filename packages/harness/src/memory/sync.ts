/**
 * Two-way sync of two memory sets (the desktop's global memory and the server's per-owner memory).
 *
 * Memories are matched by the slug of their name. The caller keeps a "base": the content hash of every memory as
 * it was after the last sync. With it each side's change is known:
 *  - changed on one side only: that side's version is copied to the other;
 *  - deleted on one side and unchanged on the other: deleted on the other too;
 *  - deleted on one side but edited on the other: the edit wins and is copied back;
 *  - changed on both sides (or different on both at the first sync): a conflict. The newest version (by `updated`)
 *    keeps the name on both sides and the other is kept as a copy named "<name> (conflict, <side> <date>)", so
 *    nothing is lost.
 */
import { createHash } from 'node:crypto';
import { memorySlug, type MemoryType } from './store.js';

export interface MemorySnapshot {
  name: string;
  description: string;
  type: MemoryType;
  content: string;
  /** ISO 8601; missing on hand-written files (treated as oldest). */
  updated?: string;
  /** Optional end of validity (MEM-04); synced like the body. */
  validUntil?: string;
  /** Optional name of the memory that replaced this one (MEM-04); synced like the body. */
  supersededBy?: string;
}

/** One side of a sync: list everything, write one, delete one. */
export interface MemorySyncSide {
  /** Shown in conflict copies, e.g. "this computer" or "server". */
  label: string;
  list(): Promise<MemorySnapshot[]>;
  put(memory: MemorySnapshot): Promise<void>;
  remove(name: string): Promise<void>;
}

/** Slug → content hash after the last sync. */
export type MemorySyncBase = Record<string, string>;

export interface MemorySyncReport {
  /** Copied from local to remote. */
  pushed: string[];
  /** Copied from remote to local. */
  pulled: string[];
  deletedLocal: string[];
  deletedRemote: string[];
  conflicts: { name: string; winner: 'local' | 'remote'; copy: string }[];
  unchanged: number;
  /** Memories the other side refused (or a write that failed); left as they were and tried again next sync. */
  failed: { name: string; error: string }[];
}

/**
 * Content hash of a memory: name, description, type and body (and `validUntil` / `supersededBy` when set); not the
 * timestamp. A memory without the two optional fields hashes as it always did, so existing sync bases stay valid.
 */
export function memoryHash(m: Pick<MemorySnapshot, 'name' | 'description' | 'type' | 'content' | 'validUntil' | 'supersededBy'>): string {
  const parts: string[] = [m.name.trim(), m.description.replace(/\s+/g, ' ').trim(), m.type, m.content.trim()];
  const until = m.validUntil?.trim() ?? '';
  const by = m.supersededBy?.trim() ?? '';
  if (until || by) parts.push(until, by);
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
}

const time = (m: MemorySnapshot): number => {
  const t = m.updated ? Date.parse(m.updated) : NaN;
  return Number.isFinite(t) ? t : 0;
};

function byKey(list: MemorySnapshot[]): Map<string, MemorySnapshot> {
  const out = new Map<string, MemorySnapshot>();
  for (const m of list) {
    const key = memorySlug(m.name);
    const prev = out.get(key);
    if (!prev || time(m) > time(prev)) out.set(key, m);
  }
  return out;
}

export async function syncMemories(local: MemorySyncSide, remote: MemorySyncSide, base: MemorySyncBase, options: { now?: () => Date } = {}): Promise<{ base: MemorySyncBase; report: MemorySyncReport }> {
  const now = options.now ?? (() => new Date());
  const [l, r] = await Promise.all([local.list(), remote.list()]);
  const L = byKey(l);
  const R = byKey(r);
  const taken = new Set([...L.keys(), ...R.keys()]);
  const next: MemorySyncBase = {};
  const report: MemorySyncReport = { pushed: [], pulled: [], deletedLocal: [], deletedRemote: [], conflicts: [], unchanged: 0, failed: [] };

  /**
   * "<name> (conflict, <side> <date>)", unique by slug. Slugs are cut at 60 characters, so a long name is shortened
   * first: otherwise the copy would share the original's slug (and file) and no counter could tell them apart.
   */
  const copyName = (m: MemorySnapshot, side: MemorySyncSide): string => {
    const date = (m.updated ?? now().toISOString()).slice(0, 10);
    for (let i = 1; i <= 999; i++) {
      const tag = ` (conflict${i > 1 ? ` ${i}` : ''}, ${side.label} ${date})`;
      let stem = m.name.trim().slice(0, 60);
      while (stem.length > 1 && memorySlug(`${stem}${tag}`).length > 56) stem = stem.slice(0, -1);
      const shortened = stem.length < m.name.trim().length;
      const name = `${shortened ? `${stem.trimEnd()}…` : stem}${tag}`;
      const slug = memorySlug(name);
      if (slug.length > 56 || taken.has(slug)) continue;
      taken.add(slug);
      return name;
    }
    throw new Error(`no free name for a conflict copy of "${m.name}"`);
  };

  for (const key of [...taken].sort()) {
    if (!L.has(key) && !R.has(key)) continue; // a conflict copy reserved its slug above
    const lm = L.get(key);
    const rm = R.get(key);
    const b = base[key];
    try {
      if (lm && rm) {
        const lh = memoryHash(lm);
        const rh = memoryHash(rm);
        if (lh === rh) {
          next[key] = lh;
          report.unchanged++;
        } else if (b === lh) {
          await local.put(rm);
          next[key] = rh;
          report.pulled.push(rm.name);
        } else if (b === rh) {
          await remote.put(lm);
          next[key] = lh;
          report.pushed.push(lm.name);
        } else {
          // Both changed: the newest keeps the name, the other is kept as a copy on both sides. The copies are
          // written first, so a failure part way never loses the version that is about to be replaced.
          const localWins = time(lm) >= time(rm);
          const [winner, loser, loserSide] = localWins ? [lm, rm, remote] : [rm, lm, local];
          const copy: MemorySnapshot = { ...loser, name: copyName(loser, loserSide) };
          await local.put(copy);
          await remote.put(copy);
          next[memorySlug(copy.name)] = memoryHash(copy);
          if (localWins) await remote.put(winner);
          else await local.put(winner);
          next[key] = memoryHash(winner);
          report.conflicts.push({ name: winner.name, winner: localWins ? 'local' : 'remote', copy: copy.name });
        }
      } else if (lm) {
        const lh = memoryHash(lm);
        if (b !== undefined && b === lh) {
          await local.remove(lm.name);
          report.deletedLocal.push(lm.name);
        } else {
          await remote.put(lm);
          next[key] = lh;
          report.pushed.push(lm.name);
        }
      } else if (rm) {
        const rh = memoryHash(rm);
        if (b !== undefined && b === rh) {
          await remote.remove(rm.name);
          report.deletedRemote.push(rm.name);
        } else {
          await local.put(rm);
          next[key] = rh;
          report.pulled.push(rm.name);
        }
      }
    } catch (err) {
      // One memory the other side refuses (too long, say) must not stop the rest; it is tried again next time.
      if (b !== undefined && next[key] === undefined) next[key] = b;
      report.failed.push({ name: (lm ?? rm)!.name, error: (err as Error).message });
    }
  }
  return { base: next, report };
}
