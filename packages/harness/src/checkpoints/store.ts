/**
 * Checkpoints: undo for the agent's file edits (docs/AGENT-UNDO.md).
 *
 * Before the `write`, `edit` and `multi_edit` tools change a file, the original is copied into the session's
 * checkpoint folder (`<session>.checkpoints/` next to the transcript). Copies are grouped by turn: one turn is one
 * user message and everything the agent did to answer it. A host can then revert one turn, or every turn of the
 * session: originals come back, files the agent created are deleted. A file that changed since the agent last wrote
 * it (by the user, a shell command or a later turn) is never overwritten: the revert is refused and the report says
 * which files and why.
 *
 * Copies are kept per file only up to `maxFileBytes`, and per session up to `maxTotalBytes` / `maxTurns`; the
 * oldest turns are dropped first. Changes made by shell commands are not tracked.
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import { REVERT_NOTE_PREFIX } from '@moonpie/shared';
import type { Environment } from '../env/types.js';
import { clip } from '../util/truncate.js';
import { newId } from '../util/ids.js';

export interface CheckpointLimits {
  /** Largest file that is copied before an edit. Larger files are edited but cannot be reverted. Default 8 MB. */
  maxFileBytes: number;
  /** Copies kept per session; the oldest turns are dropped first. Default 256 MB. */
  maxTotalBytes: number;
  /** Turns kept per session. Default 100. */
  maxTurns: number;
}

export const DEFAULT_CHECKPOINT_LIMITS: CheckpointLimits = { maxFileBytes: 8 * 1024 * 1024, maxTotalBytes: 256 * 1024 * 1024, maxTurns: 100 };

/** Why a file of a turn has no copy. */
export type CheckpointSkip = 'too_large' | 'over_budget' | 'unreadable';

export interface CheckpointFile {
  /** Absolute path in the session's environment. */
  path: string;
  /** The file existed before the turn first changed it (false: the agent created it). */
  existed: boolean;
  /** sha256 of the original content (its copy is `blobs/<hash>`). */
  blob?: string;
  /** Size of the original. */
  size?: number;
  /** Set when no copy was kept; such a file cannot be reverted. */
  skipped?: CheckpointSkip;
  /** sha256 of the content the agent left (null: no file). Undefined when unknown (a file too large to read). */
  after?: string | null;
  /** Tool calls of the turn that changed the file. */
  toolCallIds: string[];
}

export interface CheckpointTurn {
  /** `cp_...`. */
  id: string;
  startedAt: number;
  /** The start of the user's message, for lists. */
  prompt: string;
  files: CheckpointFile[];
  revertedAt?: number;
  /** The copies were dropped to stay within the limits: the turn can no longer be reverted. */
  pruned?: boolean;
  /** The agent was told about the revert (the note goes with the next user message). */
  announced?: boolean;
}

/** A turn as a host shows it (no hashes). */
export interface CheckpointTurnInfo {
  id: string;
  startedAt: number;
  prompt: string;
  files: { path: string; created: boolean; revertible: boolean; skipped?: CheckpointSkip }[];
  reverted: boolean;
  revertedAt: number | null;
  pruned: boolean;
}

export type CheckpointConflictReason = 'changed' | 'deleted' | 'later_turn' | 'recreated';

export interface RevertReport {
  /** True when every file was handled; false when the revert was refused (nothing changed) or left files out. */
  ok: boolean;
  /** Nothing was changed because of conflicts (only when `skipConflicts` was not set). */
  refused: boolean;
  turnIds: string[];
  /** Files put back to their earlier content. */
  restored: string[];
  /** Files the agent created that were deleted. */
  deleted: string[];
  /** Files left alone because they changed after the agent wrote them. */
  conflicts: { path: string; reason: CheckpointConflictReason; detail: string }[];
  /** Files left alone because no copy was kept (too large, over the budget). */
  skipped: { path: string; reason: CheckpointSkip; detail: string }[];
  /** Files that could not be written or removed. */
  failed: { path: string; detail: string }[];
}

export class CheckpointError extends Error {
  constructor(
    readonly code: 'not_found' | 'already_reverted' | 'pruned' | 'nothing_to_revert' | 'invalid',
    message: string,
  ) {
    super(message);
    this.name = 'CheckpointError';
  }
}

interface CheckpointIndex {
  v: 1;
  turns: CheckpointTurn[];
}

/** What a tool hands the recorder; `ctx.services.checkpoints`. */
export interface CheckpointRecorder {
  readonly turnId: string;
  /** Before a tool changes `path`: keep its original (first change in the turn only). Never throws. */
  before(path: string, toolCallId: string): Promise<{ turnId: string; skipped?: CheckpointSkip } | null>;
  /** After a tool wrote `data` to `path`. Never throws. */
  after(path: string, data: string | Uint8Array): Promise<void>;
}

const HASH_RE = /^[a-f0-9]{64}$/;
export const CHECKPOINT_TURN_ID_RE = /^cp_[a-z0-9]{6,40}$/;

const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');

const SKIP_TEXT: Record<CheckpointSkip, string> = {
  too_large: 'the file was too large to keep a copy of',
  over_budget: 'the session had used up its space for copies',
  unreadable: 'the file could not be read before it was changed',
};

function describeConflict(reason: CheckpointConflictReason): string {
  switch (reason) {
    case 'changed':
      return 'the file changed after the agent wrote it';
    case 'deleted':
      return 'the file was deleted after the agent wrote it';
    case 'recreated':
      return 'the agent deleted or never finished this file, but it exists now';
    case 'later_turn':
      return 'a later turn changed this file too; revert that turn first';
  }
}

/** The checkpoint folder of a session transcript file (`<dir>/<id>.jsonl` -> `<dir>/<id>.checkpoints`). */
export function checkpointDirFor(sessionFile: string): string {
  return sessionFile.replace(/\.jsonl$/, '') + '.checkpoints';
}

export class CheckpointStore {
  readonly limits: CheckpointLimits;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly dir: string,
    limits: Partial<CheckpointLimits> = {},
  ) {
    this.limits = { ...DEFAULT_CHECKPOINT_LIMITS, ...limits };
  }

  /** The store of a session transcript file. */
  static forSessionFile(sessionFile: string, limits?: Partial<CheckpointLimits>): CheckpointStore {
    return new CheckpointStore(checkpointDirFor(sessionFile), limits);
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private get indexFile(): string {
    return nodePath.join(this.dir, 'index.json');
  }

  private blobFile(hash: string): string {
    if (!HASH_RE.test(hash)) throw new CheckpointError('invalid', 'invalid checkpoint copy');
    return nodePath.join(this.dir, 'blobs', hash);
  }

  private async readIndex(): Promise<CheckpointIndex> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.indexFile, 'utf8')) as CheckpointIndex;
      if (parsed && Array.isArray(parsed.turns)) return { v: 1, turns: parsed.turns.filter((t) => t && typeof t.id === 'string' && Array.isArray(t.files)) };
    } catch {
      // missing or unreadable: start empty
    }
    return { v: 1, turns: [] };
  }

  private async writeIndex(index: CheckpointIndex): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true });
    const tmp = `${this.indexFile}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(index), 'utf8');
    await fs.rename(tmp, this.indexFile);
  }

  /** Turns, oldest first. */
  async list(): Promise<CheckpointTurnInfo[]> {
    const index = await this.serial(() => this.readIndex());
    return index.turns.map(toInfo);
  }

  /** One turn, or null. */
  async get(turnId: string): Promise<CheckpointTurnInfo | null> {
    const turns = await this.list();
    return turns.find((t) => t.id === turnId) ?? null;
  }

  /**
   * A recorder for one turn. Nothing is written until a tool changes a file, so a turn that only reads leaves no
   * entry.
   */
  recorder(env: Environment, init: { prompt: string; turnId?: string }): CheckpointRecorder {
    const turnId = init.turnId ?? newId('cp').toLowerCase();
    const prompt = clip(init.prompt.replace(/\s+/g, ' ').trim(), 160);
    const startedAt = Date.now();
    const store = this;
    return {
      turnId,
      async before(path, toolCallId) {
        try {
          return await store.serial(() => store.capture(env, { id: turnId, prompt, startedAt }, path, toolCallId));
        } catch {
          return null;
        }
      },
      async after(path, data) {
        try {
          await store.serial(async () => {
            const index = await store.readIndex();
            const file = index.turns.find((t) => t.id === turnId)?.files.find((f) => f.path === path);
            if (!file) return;
            file.after = sha256(data);
            await store.writeIndex(index);
          });
        } catch {
          // A missing "after" hash makes the revert refuse this file: safe.
        }
      },
    };
  }

  private async capture(env: Environment, turnInit: { id: string; prompt: string; startedAt: number }, path: string, toolCallId: string): Promise<{ turnId: string; skipped?: CheckpointSkip }> {
    const index = await this.readIndex();
    let turn = index.turns.find((t) => t.id === turnInit.id);
    if (!turn) {
      turn = { id: turnInit.id, startedAt: turnInit.startedAt, prompt: turnInit.prompt, files: [] };
      index.turns.push(turn);
    }
    const existing = turn.files.find((f) => f.path === path);
    if (existing) {
      if (!existing.toolCallIds.includes(toolCallId)) existing.toolCallIds.push(toolCallId);
      await this.writeIndex(index);
      return { turnId: turn.id, ...(existing.skipped ? { skipped: existing.skipped } : {}) };
    }
    const file: CheckpointFile = { path, existed: false, after: null, toolCallIds: [toolCallId] };
    turn.files.push(file);
    const st = await env.stat(path).catch(() => null);
    if (st && st.type === 'file') {
      file.existed = true;
      file.size = st.size;
      if (st.size > this.limits.maxFileBytes) {
        file.skipped = 'too_large';
        file.after = undefined;
      } else {
        let bytes: Uint8Array | null = null;
        try {
          bytes = await env.readFile(path);
        } catch {
          file.skipped = 'unreadable';
          file.after = undefined;
        }
        if (bytes) {
          const hash = sha256(bytes);
          file.after = hash;
          file.size = bytes.length;
          const room = this.makeRoom(index, turn.id, hash, bytes.length);
          if (!room) {
            file.skipped = 'over_budget';
          } else {
            const blob = this.blobFile(hash);
            await fs.mkdir(nodePath.dirname(blob), { recursive: true });
            if (!(await exists(blob))) await fs.writeFile(blob, bytes);
            file.blob = hash;
          }
        }
      }
    } else if (st) {
      // A directory or something else: nothing the file tools would overwrite, but do not claim it can be reverted.
      file.existed = true;
      file.skipped = 'unreadable';
      file.after = undefined;
    }
    this.pruneTurns(index, turn.id);
    await this.writeIndex(index);
    await this.collectGarbage(index);
    return { turnId: turn.id, ...(file.skipped ? { skipped: file.skipped } : {}) };
  }

  /** Bytes of the distinct copies the index refers to. */
  private usedBytes(index: CheckpointIndex, extra?: { hash: string; size: number }): number {
    const seen = new Map<string, number>();
    for (const t of index.turns) if (!t.pruned) for (const f of t.files) if (f.blob) seen.set(f.blob, f.size ?? 0);
    if (extra) seen.set(extra.hash, extra.size);
    let n = 0;
    for (const v of seen.values()) n += v;
    return n;
  }

  /** Drop the copies of the oldest other turns until `size` more bytes fit. False when even that is not enough. */
  private makeRoom(index: CheckpointIndex, currentId: string, hash: string, size: number): boolean {
    if (size > this.limits.maxTotalBytes) return false;
    while (this.usedBytes(index, { hash, size }) > this.limits.maxTotalBytes) {
      const oldest = index.turns.find((t) => !t.pruned && t.id !== currentId && t.files.some((f) => f.blob));
      if (!oldest) return false;
      prune(oldest);
    }
    return true;
  }

  private pruneTurns(index: CheckpointIndex, currentId: string): void {
    while (index.turns.length > this.limits.maxTurns) {
      const i = index.turns.findIndex((t) => t.id !== currentId);
      if (i === -1) break;
      index.turns.splice(i, 1);
    }
  }

  /** Delete copies no turn refers to any more. */
  private async collectGarbage(index: CheckpointIndex): Promise<void> {
    const live = new Set<string>();
    for (const t of index.turns) if (!t.pruned) for (const f of t.files) if (f.blob) live.add(f.blob);
    let names: string[];
    try {
      names = await fs.readdir(nodePath.join(this.dir, 'blobs'));
    } catch {
      return;
    }
    for (const name of names) if (HASH_RE.test(name) && !live.has(name)) await fs.rm(nodePath.join(this.dir, 'blobs', name), { force: true });
  }

  /**
   * Revert one turn (`turnId`) or every turn not yet reverted (`all`). Without `skipConflicts`, any file that
   * changed since the agent wrote it makes the whole revert refuse (nothing is changed) and the report lists why.
   * With it, the other files are reverted and the conflicting ones are left as they are.
   */
  revert(env: Environment, target: { turnId: string } | { all: true }, options: { skipConflicts?: boolean } = {}): Promise<RevertReport> {
    return this.serial(async () => {
      const index = await this.readIndex();
      const open = index.turns.filter((t) => !t.revertedAt && !t.pruned);
      let chosen: CheckpointTurn[];
      if ('turnId' in target) {
        if (!CHECKPOINT_TURN_ID_RE.test(target.turnId)) throw new CheckpointError('invalid', 'invalid turn id');
        const turn = index.turns.find((t) => t.id === target.turnId);
        if (!turn) throw new CheckpointError('not_found', 'There are no saved file changes for that turn.');
        if (turn.revertedAt) throw new CheckpointError('already_reverted', 'That turn was already reverted.');
        if (turn.pruned) throw new CheckpointError('pruned', 'The copies of that turn were dropped to save space, so it can no longer be reverted.');
        chosen = [turn];
      } else {
        chosen = open;
        if (chosen.length === 0) throw new CheckpointError('nothing_to_revert', 'There are no agent file changes left to revert.');
      }
      const chosenIds = new Set(chosen.map((t) => t.id));
      const report: RevertReport = { ok: true, refused: false, turnIds: chosen.map((t) => t.id), restored: [], deleted: [], conflicts: [], skipped: [], failed: [] };

      // One plan per path: the state before the earliest chosen turn, the content left by the latest one.
      interface Plan {
        path: string;
        first: CheckpointFile;
        last: CheckpointFile;
        lastTurn: CheckpointTurn;
      }
      const plans = new Map<string, Plan>();
      for (const turn of index.turns) {
        if (!chosenIds.has(turn.id)) continue;
        for (const f of turn.files) {
          const p = plans.get(f.path);
          if (p) {
            p.last = f;
            p.lastTurn = turn;
          } else plans.set(f.path, { path: f.path, first: f, last: f, lastTurn: turn });
        }
      }
      const actions: { plan: Plan; action: 'restore' | 'delete' | 'none' }[] = [];
      for (const plan of plans.values()) {
        const { path, first, last, lastTurn } = plan;
        if (first.skipped) {
          report.skipped.push({ path, reason: first.skipped, detail: SKIP_TEXT[first.skipped] });
          continue;
        }
        if (first.existed && !first.blob) {
          report.skipped.push({ path, reason: 'unreadable', detail: SKIP_TEXT.unreadable });
          continue;
        }
        // A later turn that is still in place changed the file after this one.
        const lastPos = index.turns.indexOf(lastTurn);
        const later = open.find((t) => !chosenIds.has(t.id) && index.turns.indexOf(t) > lastPos && t.files.some((f) => f.path === path));
        if (later) {
          report.conflicts.push({ path, reason: 'later_turn', detail: describeConflict('later_turn') });
          continue;
        }
        if (last.after === undefined) {
          report.conflicts.push({ path, reason: 'changed', detail: 'the content the agent left is unknown, so it cannot be checked' });
          continue;
        }
        const now = await currentHash(env, path);
        if (now === 'unreadable') {
          report.failed.push({ path, detail: 'the file could not be read to check it' });
          continue;
        }
        if (now !== last.after) {
          const reason: CheckpointConflictReason = now === null ? 'deleted' : last.after === null ? 'recreated' : 'changed';
          // A created file that is gone already needs no work.
          if (now === null && !first.existed) {
            actions.push({ plan, action: 'none' });
            continue;
          }
          report.conflicts.push({ path, reason, detail: describeConflict(reason) });
          continue;
        }
        actions.push({ plan, action: first.existed ? 'restore' : now === null ? 'none' : 'delete' });
      }

      if (report.conflicts.length > 0 && !options.skipConflicts) {
        report.ok = false;
        report.refused = true;
        return report;
      }

      for (const { plan, action } of actions) {
        try {
          if (action === 'restore') {
            const bytes = await fs.readFile(this.blobFile(plan.first.blob!));
            if (sha256(bytes) !== plan.first.blob) throw new Error('the saved copy is damaged');
            await env.writeFile(plan.path, bytes);
            report.restored.push(plan.path);
          } else if (action === 'delete') {
            await env.remove(plan.path);
            report.deleted.push(plan.path);
          }
        } catch (err) {
          report.failed.push({ path: plan.path, detail: err instanceof Error ? err.message : String(err) });
        }
      }

      const now = Date.now();
      for (const turn of chosen) {
        turn.revertedAt = now;
        turn.announced = false;
      }
      await this.writeIndex(index);
      report.ok = report.conflicts.length === 0 && report.skipped.length === 0 && report.failed.length === 0;
      return report;
    });
  }

  /**
   * A note for the agent about reverts it has not been told of yet (null when there are none); marks them told.
   * The agent adds it to the next user message so it does not assume its earlier edits are still there.
   */
  takeRevertNote(): Promise<string | null> {
    return this.serial(async () => {
      const index = await this.readIndex();
      const fresh = index.turns.filter((t) => t.revertedAt && t.announced === false);
      if (fresh.length === 0) return null;
      const paths = [...new Set(fresh.flatMap((t) => t.files.map((f) => f.path)))];
      for (const t of fresh) t.announced = true;
      await this.writeIndex(index);
      const shown = paths.slice(0, 20).join(', ') + (paths.length > 20 ? `, and ${paths.length - 20} more` : '');
      return `${REVERT_NOTE_PREFIX} the file changes you made in ${fresh.length === 1 ? 'an earlier turn' : `${fresh.length} earlier turns`}. These files are back to how they were before (files you created there were deleted, unless they had changed since): ${shown}. Read a file again before you edit it.]`;
    });
  }

  /** Remove every copy and the index. */
  async remove(): Promise<void> {
    await this.serial(() => fs.rm(this.dir, { recursive: true, force: true }));
  }
}

function prune(turn: CheckpointTurn): void {
  turn.pruned = true;
  for (const f of turn.files) delete f.blob;
}

function toInfo(t: CheckpointTurn): CheckpointTurnInfo {
  return {
    id: t.id,
    startedAt: t.startedAt,
    prompt: t.prompt,
    files: t.files.map((f) => ({ path: f.path, created: !f.existed, revertible: !t.pruned && !f.skipped && (!f.existed || !!f.blob), ...(f.skipped ? { skipped: f.skipped } : {}) })),
    reverted: !!t.revertedAt,
    revertedAt: t.revertedAt ?? null,
    pruned: !!t.pruned,
  };
}

async function exists(p: string): Promise<boolean> {
  return fs.access(p).then(
    () => true,
    () => false,
  );
}

/** sha256 of a file now, null when it does not exist, 'unreadable' on other errors. */
async function currentHash(env: Environment, path: string): Promise<string | null | 'unreadable'> {
  const st = await env.stat(path).catch(() => undefined);
  if (st === undefined) return 'unreadable';
  if (st === null) return null;
  if (st.type !== 'file') return 'unreadable';
  try {
    return sha256(await env.readFile(path));
  } catch {
    return 'unreadable';
  }
}
