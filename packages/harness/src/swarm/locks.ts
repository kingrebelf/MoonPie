import picomatch from 'picomatch';
import type { ToolRegistry } from '../tools/registry.js';
import type { Tool, ToolContext, ToolResult } from '../tools/types.js';

export interface LockEvent {
  path: string;
  owner: string;
  action: 'acquired' | 'released' | 'waiting' | 'conflict';
  holder?: string;
}

/**
 * Per-file write locks for workers that share one working tree. A worker takes the lock of a file the first time it
 * writes it and keeps it until it finishes (`releaseAll`), so two workers never edit the same file at once; a worker
 * that wants a file another holds waits a while, then gets a message it can act on.
 */
export class WriteLocks {
  private readonly holders = new Map<string, string>();
  private readonly waiters = new Set<() => void>();

  constructor(private readonly onEvent: (event: LockEvent) => void = () => {}) {}

  holder(path: string): string | null {
    return this.holders.get(path) ?? null;
  }

  held(owner: string): string[] {
    return [...this.holders].filter(([, holder]) => holder === owner).map(([path]) => path);
  }

  tryAcquire(path: string, owner: string): { ok: true } | { ok: false; holder: string } {
    const holder = this.holders.get(path);
    if (holder && holder !== owner) return { ok: false, holder };
    if (!holder) {
      this.holders.set(path, owner);
      this.onEvent({ path, owner, action: 'acquired' });
    }
    return { ok: true };
  }

  /** Wait up to `waitMs` for the file. */
  async acquire(path: string, owner: string, options: { waitMs: number; signal?: AbortSignal }): Promise<{ ok: true } | { ok: false; holder: string }> {
    let result = this.tryAcquire(path, owner);
    if (result.ok) return result;
    this.onEvent({ path, owner, action: 'waiting', holder: result.holder });
    const deadline = Date.now() + options.waitMs;
    while (!result.ok && Date.now() < deadline && !options.signal?.aborted) {
      await new Promise<void>((resolve) => {
        const wake = (): void => {
          this.waiters.delete(wake);
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(wake, Math.min(1000, Math.max(10, deadline - Date.now())));
        this.waiters.add(wake);
      });
      result = this.tryAcquire(path, owner);
    }
    if (!result.ok) this.onEvent({ path, owner, action: 'conflict', holder: result.holder });
    return result;
  }

  releaseAll(owner: string): void {
    for (const [path, holder] of [...this.holders]) {
      if (holder !== owner) continue;
      this.holders.delete(path);
      this.onEvent({ path, owner, action: 'released' });
    }
    for (const wake of [...this.waiters]) wake();
  }
}

/** Tools that write files by path. `bash` can write too; only worktree isolation contains it. */
export const WRITE_TOOLS = ['write', 'edit', 'multi_edit'] as const;

export interface GuardOptions {
  locks: WriteLocks;
  owner: string;
  /** Display name of the owner, for messages. */
  ownerName?: string;
  /** Names of other owners, for messages. */
  nameOf?: (owner: string) => string;
  /** Root the scope globs are relative to. */
  root: string;
  /** Declared write scope (globs). Empty = no declared scope. */
  writes: string[];
  /** `strict`: a write outside the scope is refused; `warn`: it is allowed with a note. Default `warn`. */
  scope?: 'strict' | 'warn';
  /** How long to wait for a file another worker holds. Default 90 s. */
  waitMs?: number;
}

/** A copy of `registry` whose write tools take the file's lock first and check the declared write scope. */
export function guardWriteTools(registry: ToolRegistry, options: GuardOptions): ToolRegistry {
  const guarded = registry.clone();
  const scope = options.writes.length ? picomatch(options.writes, { dot: true }) : null;
  for (const name of WRITE_TOOLS) {
    const tool = registry.get(name) as Tool | undefined;
    if (!tool) continue;
    const wrapped: Tool = {
      ...tool,
      async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
        const raw = typeof args.path === 'string' ? args.path : '';
        if (!raw) return tool.execute(args, ctx);
        const abs = ctx.env.resolve(raw);
        const rel = ctx.env.path.relative(options.root, abs).replace(/\\/g, '/');
        const outside = rel.startsWith('..') || ctx.env.path.isAbsolute(rel);
        let note = '';
        if (scope && !outside && !scope(rel)) {
          const allowed = options.writes.join(', ');
          if (options.scope === 'strict') {
            return { isError: true, content: `${rel} is outside your write scope (${allowed}). Another worker may own it. Do not change it; say in your report what change it needs.` };
          }
          note = `\n[Note: ${rel} is outside your declared write scope (${allowed}); keep such changes small and mention them in your report.]`;
        }
        const key = outside ? abs : rel;
        const got = await options.locks.acquire(key, options.owner, { waitMs: options.waitMs ?? 90_000, signal: ctx.signal });
        if (!got.ok) {
          const who = options.nameOf?.(got.holder) ?? got.holder;
          return {
            isError: true,
            content: `${rel} is being edited by worker ${who} right now (waited ${Math.round((options.waitMs ?? 90_000) / 1000)} s). Work on your other files first and try again later, or leave this change to ${who} and describe it in your report.`,
          };
        }
        const result = await tool.execute(args, ctx);
        return note && !result.isError ? { ...result, content: result.content + note } : result;
      },
    };
    guarded.register(wrapped);
  }
  return guarded;
}
