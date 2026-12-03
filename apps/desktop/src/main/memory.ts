/** Memory browser and project-instructions editor. Global memory is on this computer; project memory lives in the environment. */
import nodePath from 'node:path';
import { envFs, INSTRUCTION_FILES, localFs, MemoryStore, type Environment } from '@moonpie/harness';
import {
  AGENT_MEMORY_LIMITS, buildImportPreview, parseMemoryImport, toMemoryMarkdown, toMoonPieExport,
  type AgentMemoryType, type MemoryImportConflict, type MemoryImportPreview, type MemoryImportPreviewRequest, type MemoryImportResult, type ParsedImport, type PortableMemory,
} from '@moonpie/shared';
import type { EnvSpec, InstructionsDoc, MemoryDoc, MemoryItem, MemoryScopeRef, MemorySearchHit } from '../shared/types.js';
import { AppError, type AppContext } from './context.js';
import type { EnvManager } from './env-manager.js';

export class MemoryService {
  constructor(
    private readonly ctx: AppContext,
    private readonly envs: EnvManager,
  ) {}

  private get globalDir(): string {
    return nodePath.join(this.ctx.paths.harness, 'memory');
  }

  private async within<T>(ref: MemoryScopeRef, fn: (store: MemoryStore, dir: string) => Promise<T>): Promise<T> {
    if (ref.scope === 'global') return fn(new MemoryStore({ global: { fs: localFs, dir: this.globalDir } }), this.globalDir);
    const lease = await this.envs.acquire(ref.env);
    try {
      const dir = lease.env.path.join(lease.env.cwd, '.moonpie', 'memory');
      return await fn(new MemoryStore({ project: { fs: envFs(lease.env), dir } }), dir);
    } finally {
      await lease.release();
    }
  }

  async list(ref: MemoryScopeRef): Promise<{ items: MemoryItem[]; dir: string; error?: string }> {
    try {
      return await this.within(ref, async (store, dir) => ({ items: (await store.list(ref.scope)) as MemoryItem[], dir }));
    } catch (err) {
      return { items: [], dir: '', error: (err as Error).message };
    }
  }

  read(ref: MemoryScopeRef, name: string): Promise<MemoryDoc | null> {
    return this.within(ref, async (store) => (await store.read(ref.scope, name)) as MemoryDoc | null);
  }

  write(ref: MemoryScopeRef, input: { previousName?: string; name: string; description: string; type: string; content: string }): Promise<MemoryItem> {
    return this.within(ref, async (store) => {
      const entry = await store.write(ref.scope, { name: input.name, description: input.description, type: input.type, content: input.content });
      if (input.previousName && input.previousName !== input.name) {
        const old = await store.read(ref.scope, input.previousName);
        if (old && old.file !== entry.file) await store.delete(ref.scope, input.previousName);
      }
      return entry as MemoryItem;
    });
  }

  delete(ref: MemoryScopeRef, name: string): Promise<boolean> {
    return this.within(ref, (store) => store.delete(ref.scope, name));
  }

  /** Delete several memories with one environment lease; one failure does not stop the rest. */
  deleteMany(ref: MemoryScopeRef, names: string[]): Promise<{ deleted: string[]; failed: { name: string; error: string }[] }> {
    return this.within(ref, async (store) => {
      const deleted: string[] = [];
      const failed: { name: string; error: string }[] = [];
      for (const name of [...new Set(names)]) {
        try {
          if (await store.delete(ref.scope, name)) deleted.push(name);
          else failed.push({ name, error: 'not found' });
        } catch (err) {
          failed.push({ name, error: (err as Error).message });
        }
      }
      return { deleted, failed };
    });
  }

  async search(ref: MemoryScopeRef, query: string, limit = 50): Promise<{ hits: MemorySearchHit[]; error?: string }> {
    try {
      return await this.within(ref, async (store) => ({ hits: (await store.search(query, { scope: ref.scope, limit })) as MemorySearchHit[] }));
    } catch (err) {
      return { hits: [], error: (err as Error).message };
    }
  }

  /** Every memory of a scope as Moon-Pie JSON or Markdown, with the file name to save it under (docs/MEMORY-IMPORT-EXPORT.md). */
  exportText(ref: MemoryScopeRef, format: 'json' | 'markdown'): Promise<{ name: string; content: string }> {
    return this.within(ref, async (store) => {
      const memories: PortableMemory[] = (await store.records(ref.scope)).map((r) => ({ name: r.name, description: r.description, type: r.type as AgentMemoryType, content: r.content, ...(r.updated ? { updated: r.updated } : {}) }));
      const day = new Date().toISOString().slice(0, 10);
      const base = `moonpie-${ref.scope === 'global' ? 'memories' : 'project-memories'}-${day}`;
      if (format === 'markdown') return { name: `${base}.md`, content: toMemoryMarkdown(memories) };
      return { name: `${base}.json`, content: JSON.stringify(toMoonPieExport(memories, { app: 'Moon-Pie', scope: ref.scope }), null, 2) + '\n' };
    });
  }

  /** What an import would add, checked against this scope's memories; nothing is saved. */
  previewImport(ref: MemoryScopeRef, input: MemoryImportPreviewRequest): Promise<MemoryImportPreview> {
    const read: ParsedImport =
      'text' in input
        ? parseMemoryImport(input.text, { ...(input.filename ? { filename: input.filename } : {}), ...(input.format ? { format: input.format } : {}) })
        : { format: input.format ?? 'json-list', items: input.items.filter((i) => i.content.trim()), warnings: input.warnings ?? [] };
    return this.within(ref, async (store) => buildImportPreview(read, await store.records(ref.scope)));
  }

  /** Save the chosen memories; name clashes are renamed, replaced or skipped. */
  commitImport(ref: MemoryScopeRef, items: PortableMemory[], onConflict: MemoryImportConflict): Promise<MemoryImportResult> {
    return this.within(ref, (store) => store.importMany(ref.scope, items, { onConflict, limit: AGENT_MEMORY_LIMITS.count }));
  }

  private async findInstructions(env: Environment): Promise<InstructionsDoc> {
    for (const file of INSTRUCTION_FILES) {
      const p = env.path.join(env.cwd, file);
      const st = await env.stat(p).catch(() => null);
      if (st?.type === 'file') {
        const bytes = await env.readFile(p);
        return { path: p, file, exists: true, content: Buffer.from(bytes).toString('utf8') };
      }
    }
    return { path: env.path.join(env.cwd, 'MOONPIE.md'), file: 'MOONPIE.md', exists: false, content: '' };
  }

  async getInstructions(spec: EnvSpec): Promise<InstructionsDoc> {
    const lease = await this.envs.acquire(spec);
    try {
      return await this.findInstructions(lease.env);
    } finally {
      await lease.release();
    }
  }

  /** Always writes MOONPIE.md, which takes precedence over AGENTS.md and CLAUDE.md; those are never changed. */
  async setInstructions(spec: EnvSpec, content: string): Promise<InstructionsDoc> {
    const lease = await this.envs.acquire(spec);
    try {
      const p = lease.env.path.join(lease.env.cwd, 'MOONPIE.md');
      try {
        await lease.env.writeFile(p, content);
      } catch (err) {
        throw new AppError('write_failed', `Could not write ${p}: ${(err as Error).message}`);
      }
      return { path: p, file: 'MOONPIE.md', exists: true, content };
    } finally {
      await lease.release();
    }
  }
}
