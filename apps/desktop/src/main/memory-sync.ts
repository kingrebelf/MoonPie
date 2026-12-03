/**
 * Two-way sync of global memory (this computer, `harness/memory/`) with a server's per-owner memory
 * (`/api/agents/memory*`, the memory every server-side session of the same API key reads). The algorithm is the
 * harness' `syncMemories`: one-sided changes and deletions are copied, a conflict keeps both versions (the newest
 * under the name). docs/MEMORY-SYNC.md.
 *
 * The "base" (content hashes after the last sync) is kept per server and key in `harness/memory-sync.json`, never
 * the key itself.
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import { localFs, MemoryStore, syncMemories, type MemorySnapshot, type MemorySyncBase, type MemorySyncSide } from '@moonpie/harness';
import { AGENT_MEMORY_ROUTES, type AgentMemoryItem, type AgentMemoryList, type MoonPieClient } from '@moonpie/shared';
import type { MemorySyncReport, MemorySyncStatus } from '../shared/types.js';
import { AppError, type AppContext } from './context.js';
import { keyIdOf, type ServerAuth } from './server-api.js';
import { scheduleClient, scheduleError } from './server-schedules.js';

interface SyncFile {
  version: 1;
  /** `<serverId>:<key id>` → state. */
  entries: Record<string, { base: MemorySyncBase; lastSyncAt: number; lastReport: MemorySyncReport }>;
}

const AUTO_INTERVAL_MS = 15 * 60_000;

/** The server side of a sync, over HTTP. `fetchImpl` is for tests. */
export function serverMemorySide(auth: ServerAuth, fetchImpl?: typeof fetch): MemorySyncSide {
  const client: MoonPieClient = scheduleClient(auth, fetchImpl);
  const call = async <T>(route: string, init: { method?: string; body?: unknown; query?: Record<string, string | number | undefined> } = {}): Promise<T> => {
    try {
      return await client.json<T>(route, init);
    } catch (err) {
      const e = scheduleError(err);
      if ((e as AppError).code === 'not_supported') throw new AppError('not_supported', 'This server has no memory API (it may be older than this app).');
      if ((e as AppError).code === 'forbidden') throw new AppError('forbidden', 'This API key lacks the agents scope that memory sync needs.');
      throw e;
    }
  };
  return {
    label: 'server',
    list: async () => {
      const res = await call<AgentMemoryList>(AGENT_MEMORY_ROUTES.list, { query: { content: '1' } });
      return (res.items ?? []).map((i: AgentMemoryItem) => ({
        name: i.name, description: i.description, type: i.type, content: i.content ?? '',
        ...(i.updated ? { updated: i.updated } : {}),
        ...(i.valid_until ? { validUntil: i.valid_until } : {}),
        ...(i.superseded_by ? { supersededBy: i.superseded_by } : {}),
      }));
    },
    put: async (m) => {
      // The two optional fields are always sent ('' = none), so a marker removed here is removed there too.
      await call(AGENT_MEMORY_ROUTES.one, { method: 'PUT', body: { name: m.name, description: m.description, type: m.type, content: m.content, ...(m.updated ? { updated: m.updated } : {}), valid_until: m.validUntil ?? '', superseded_by: m.supersededBy ?? '' } });
    },
    remove: async (name) => {
      await call(AGENT_MEMORY_ROUTES.one, { method: 'DELETE', query: { name } });
    },
  };
}

/** The local side: a MemoryStore's global scope. */
export function storeMemorySide(store: MemoryStore, label = 'this computer'): MemorySyncSide {
  return {
    label,
    list: async () =>
      (await store.records('global')).map((r): MemorySnapshot => ({
        name: r.name, description: r.description, type: r.type, content: r.content,
        ...(r.updated ? { updated: r.updated } : {}),
        ...(r.validUntil ? { validUntil: r.validUntil } : {}),
        ...(r.supersededBy ? { supersededBy: r.supersededBy } : {}),
      })),
    put: async (m) => void (await store.write('global', m)),
    remove: async (name) => void (await store.delete('global', name)),
  };
}

/** Which server and key a base belongs to; a key without a public id is told apart by a short hash. */
export function syncKeyOf(serverId: string, apiKey: string | null): string {
  const id = keyIdOf(apiKey) ?? (apiKey ? `h${createHash('sha256').update(apiKey).digest('hex').slice(0, 12)}` : 'nokey');
  return `${serverId}:${id}`;
}

export interface MemorySyncDeps {
  ctx: AppContext;
  auth: (serverId: string) => ServerAuth;
  serverName: (serverId: string) => string | null;
  /** Overrides for tests. */
  remote?: (auth: ServerAuth) => MemorySyncSide;
  globalDir?: string;
  now?: () => number;
}

export class MemorySyncService {
  private running: Promise<MemorySyncStatus> | null = null;
  private lastError: string | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: MemorySyncDeps) {}

  private get globalDir(): string {
    return this.deps.globalDir ?? nodePath.join(this.deps.ctx.paths.harness, 'memory');
  }

  private get file(): string {
    return nodePath.join(nodePath.dirname(this.globalDir), 'memory-sync.json');
  }

  private async load(): Promise<SyncFile> {
    try {
      const data = JSON.parse(await fs.readFile(this.file, 'utf8')) as SyncFile;
      if (data && data.version === 1 && data.entries && typeof data.entries === 'object') return data;
    } catch {
      /* missing or unreadable: start over (the next sync treats differences as conflicts and keeps both) */
    }
    return { version: 1, entries: {} };
  }

  private async save(data: SyncFile): Promise<void> {
    await fs.mkdir(nodePath.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    await fs.rename(tmp, this.file);
  }

  async status(): Promise<MemorySyncStatus> {
    const s = this.deps.ctx.settings.value.memory;
    const serverId = s.syncServerId ?? null;
    let entry: SyncFile['entries'][string] | undefined;
    if (serverId) {
      try {
        entry = (await this.load()).entries[syncKeyOf(serverId, this.deps.auth(serverId).apiKey)];
      } catch {
        entry = undefined;
      }
    }
    return {
      serverId,
      serverName: serverId ? this.deps.serverName(serverId) : null,
      auto: s.syncAuto,
      running: this.running !== null,
      lastSyncAt: entry?.lastSyncAt ?? null,
      lastReport: entry?.lastReport ?? null,
      lastError: this.lastError,
    };
  }

  /** Sync now with `serverId` (default: the one in settings). One sync at a time; a second call joins the first. */
  run(serverId?: string): Promise<MemorySyncStatus> {
    if (this.running) return this.running;
    const target = serverId ?? this.deps.ctx.settings.value.memory.syncServerId;
    if (!target) return Promise.reject(new AppError('no_server', 'Choose a server to sync global memory with.'));
    this.running = (async () => {
      try {
        const auth = this.deps.auth(target);
        const key = syncKeyOf(target, auth.apiKey);
        const data = await this.load();
        const local = storeMemorySide(new MemoryStore({ global: { fs: localFs, dir: this.globalDir } }));
        const remote = (this.deps.remote ?? serverMemorySide)(auth);
        const { base, report } = await syncMemories(local, remote, data.entries[key]?.base ?? {});
        data.entries[key] = { base, lastSyncAt: (this.deps.now ?? Date.now)(), lastReport: report };
        await this.save(data);
        this.lastError = null;
        const changed = report.pushed.length + report.pulled.length + report.deletedLocal.length + report.deletedRemote.length + report.conflicts.length;
        if (report.failed.length) this.deps.ctx.log('warn', `memory sync: ${report.failed.length} memory(ies) not synced with server ${target}`, { first: report.failed[0] });
        if (changed > 0) this.deps.ctx.log('info', `memory sync: ${changed} change(s) with server ${target}`, { pushed: report.pushed.length, pulled: report.pulled.length, conflicts: report.conflicts.length });
      } catch (err) {
        this.lastError = (err as Error).message;
        this.deps.ctx.log('warn', `memory sync with server ${target} failed`, { error: this.lastError });
        throw err;
      } finally {
        this.running = null;
      }
      return this.status();
    })();
    return this.running;
  }

  /** Sync now and every 15 minutes while "Sync automatically" is on; errors only show in the status. */
  startAuto(): void {
    const tick = (): void => {
      const s = this.deps.ctx.settings.value.memory;
      if (s.syncAuto && s.syncServerId) void this.run().catch(() => undefined);
    };
    tick();
    this.timer = setInterval(tick, AUTO_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
