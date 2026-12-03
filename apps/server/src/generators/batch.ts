import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isRecord } from '../util/misc.js';
import type { JobFile, JobRecord } from './jobs.js';

/**
 * Variations in one pass (OPT-F04, optional). A request for N variations still makes N jobs, each with its own id,
 * files and gallery entry. With `generators.batch_variations.<model>` above 1 and a worker whose manifest declares
 * `batch` for the op, the jobs of one request carry `meta.batch = {group, index, size}`: the first job (the leader,
 * `group` is its id) waits in the queue as usual; the others wait for it instead of queueing. When the leader gets
 * its GPU slot it takes the followers still waiting and asks the worker for them in the same pass (`batch_seeds`);
 * the worker writes follower n's files under `batch/<n>/`, and the server moves them into the follower's own folder
 * and finishes it. Anything else (the leader fails, is cancelled, is retried, the worker ignores `batch_seeds`, the
 * server restarts) sends each follower back to the queue alone: exactly what happens today.
 */
export interface BatchTag {
  /** The leader's job id. */
  group: string;
  /** 0 = the leader. */
  index: number;
  size: number;
}

export function batchTag(meta: Record<string, unknown>): BatchTag | null {
  const tag = meta.batch;
  if (!isRecord(tag) || typeof tag.group !== 'string' || typeof tag.index !== 'number' || typeof tag.size !== 'number') return null;
  return { group: tag.group, index: tag.index, size: tag.size };
}

export type BatchOutcome = 'done' | 'alone';

interface Follower {
  id: string;
  resolve: (outcome: BatchOutcome) => void;
}

/** Leaders that have not reached their GPU yet, and the followers waiting for them. In memory only. */
export class VariationBatches {
  private readonly open = new Map<string, Map<string, Follower>>();
  private readonly waiting = new Map<string, Follower>();

  /** A leader starts: followers may join until it takes them (or ends). */
  openGroup(leaderId: string): void {
    if (!this.open.has(leaderId)) this.open.set(leaderId, new Map());
  }

  /** A follower asks to run with its leader. null: the leader is gone or already running; run alone. */
  join(leaderId: string, followerId: string): Promise<BatchOutcome> | null {
    const group = this.open.get(leaderId);
    if (!group) return null;
    return new Promise<BatchOutcome>((resolve) => {
      const follower: Follower = {
        id: followerId,
        resolve: (outcome) => {
          this.waiting.delete(followerId);
          group.delete(followerId);
          resolve(outcome);
        },
      };
      group.set(followerId, follower);
      this.waiting.set(followerId, follower);
    });
  }

  /** The leader has its slot: the followers waiting now run with it; the group closes. */
  take(leaderId: string): Follower[] {
    const group = this.open.get(leaderId);
    this.open.delete(leaderId);
    if (!group) return [];
    const taken = [...group.values()];
    for (const follower of taken) this.waiting.delete(follower.id);
    return taken;
  }

  /** The leader ended before it ran: its followers queue alone. */
  close(leaderId: string): void {
    for (const follower of this.take(leaderId)) follower.resolve('alone');
  }

  /** A waiting follower was cancelled. True when it was waiting (not yet taken by its leader). */
  wake(followerId: string): boolean {
    const follower = this.waiting.get(followerId);
    if (!follower) return false;
    follower.resolve('alone');
    return true;
  }

  closeAll(): void {
    for (const leaderId of [...this.open.keys()]) this.close(leaderId);
  }
}

/** The seed a job asked for (the one its owner sees; the same as the worker spec's for the image model). */
export function seedOf(record: JobRecord): number {
  const seed = record.params.public.seed ?? record.params.spec.seed;
  return typeof seed === 'number' && Number.isFinite(seed) ? seed : 0;
}

/**
 * Move follower `n`'s files (`batch/<n>/<name>` in the leader's folder) into the follower's folder as `<name>`.
 * Returns the follower's file list, or null when the worker wrote none for it.
 */
export function moveBatchOutput(leaderDir: string, followerDir: string, n: number, files: readonly JobFile[]): JobFile[] | null {
  const prefix = `batch/${n}/`;
  const mine = files.filter((file) => file.name.startsWith(prefix) && !file.name.slice(prefix.length).split('/').includes('..'));
  if (mine.length === 0) return null;
  const moved: JobFile[] = [];
  for (const file of mine) {
    const name = file.name.slice(prefix.length);
    const from = join(leaderDir, file.name);
    if (!name || !existsSync(from)) return null;
    const to = join(followerDir, name);
    mkdirSync(dirname(to), { recursive: true });
    renameSync(from, to);
    moved.push({ ...file, name });
  }
  return moved;
}

/** The leader's own files, and its folder without the followers' leftovers. */
export function leaderOwnFiles(leaderDir: string, files: readonly JobFile[]): JobFile[] {
  rmSync(join(leaderDir, 'batch'), { recursive: true, force: true });
  return files.filter((file) => !file.name.startsWith('batch/'));
}
