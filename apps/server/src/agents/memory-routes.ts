/**
 * `/api/agents/memory*` (scope `agents`): the caller's own global agent memory, the one every server-side session of
 * that API key or user reads (`$MOONPIE_HOME/agents/owners/<owner>/memory/`). Each caller sees and changes only
 * their own; there is no way to name another owner. The desktop app syncs its global memory with it
 * (docs/MEMORY-SYNC.md).
 */
import { join } from 'node:path';
import { localFs, memoryHash, MemoryStore, type MemoryRecord } from '@moonpie/harness';
import {
  AGENT_MEMORY_LIMITS, AGENT_MEMORY_ROUTES, AgentMemoryNameSchema, AgentMemoryPutSchema, MEMORY_EXTRACT_SCHEMA, MEMORY_EXTRACT_SYSTEM, MEMORY_IMPORT_LIMITS,
  MEMORY_TRANSFER_ROUTES, MemoryExtractSchema, MemoryImportCommitSchema, MemoryImportPreviewSchema, buildImportPreview, memoryExtractPrompt, parseExtractReply,
  parseMemoryImport, toMemoryMarkdown, toMoonPieExport,
  type AgentMemoryItem, type AgentMemoryList, type AgentMemorySearchResult, type AgentMemoryType, type MemoryImportPreview, type MemoryImportResult, type ParsedImport, type Scope,
} from '@moonpie/shared';
import { principalActor, type Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { ApiError, badRequest, notFound } from '../http/errors.js';
import type { ProfileSelector, RouteContext, RouteDef } from '../http/registry.js';
import { refuseInIncognito } from '../incognito.js';

/** The same folder the session manager gives the harness as its data dir, plus `memory`. */
export function ownerMemoryDir(home: string, owner: string): string {
  return join(home, 'agents', 'owners', owner.replace(/[^A-Za-z0-9_-]/g, '_'), 'memory');
}

const DAY_MS = 24 * 60 * 60 * 1000;

function attachment(name: string): string {
  return `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"`;
}

/** The first zod issue as a 400. */
function invalid(what: string, error: { issues: { path: PropertyKey[]; message: string }[] }): ApiError {
  const issue = error.issues[0];
  const at = issue?.path.map(String).join('.') || 'body';
  return badRequest(`invalid ${what}: ${at}: ${issue?.message ?? 'bad value'}`, issue?.path.length ? at : undefined);
}

function item(r: MemoryRecord, withContent: boolean): AgentMemoryItem {
  return {
    name: r.name,
    description: r.description,
    type: r.type,
    file: r.file,
    ...(r.updated ? { updated: r.updated } : {}),
    ...(r.validUntil ? { valid_until: r.validUntil } : {}),
    ...(r.supersededBy ? { superseded_by: r.supersededBy } : {}),
    hash: memoryHash(r),
    ...(withContent ? { content: r.content } : {}),
  };
}

export function agentMemoryRoutes(ctx: AppContext, profiles: readonly ProfileSelector[]): RouteDef[] {
  const auth = { scope: 'agents' as Scope };
  /** One write at a time per owner: each write rebuilds the owner's MEMORY.md. */
  const queues = new Map<string, Promise<unknown>>();
  const serial = <T>(owner: string, work: () => Promise<T>): Promise<T> => {
    const run = (queues.get(owner) ?? Promise.resolve()).then(work, work);
    const tail = run.catch(() => undefined);
    queues.set(owner, tail);
    void tail.then(() => queues.get(owner) === tail && queues.delete(owner));
    return run;
  };

  const principalOf = (rc: RouteContext): Principal => {
    if (!rc.principal) throw new ApiError(401, 'unauthorized', 'missing or wrong API key');
    return rc.principal;
  };
  const storeOf = (rc: RouteContext): { owner: string; store: MemoryStore } => {
    const owner = principalActor(principalOf(rc));
    return { owner, store: new MemoryStore({ global: { fs: localFs, dir: ownerMemoryDir(ctx.paths.home, owner) } }) };
  };
  /** The memory name: `?name=` (GET, DELETE) or the body's `name` (PUT). A query, not a path part: names can be long. */
  const nameOf = (rc: RouteContext, fromBody?: unknown): string => {
    const raw = fromBody !== undefined ? fromBody : ((rc.req.query ?? {}) as Record<string, unknown>).name;
    const parsed = AgentMemoryNameSchema.safeParse(typeof raw === 'string' ? raw : '');
    if (!parsed.success) throw badRequest(`invalid memory name: ${parsed.error.issues[0]?.message ?? 'bad value'}`, 'name');
    return parsed.data;
  };
  const query = (rc: RouteContext): Record<string, string | undefined> => (rc.req.query ?? {}) as Record<string, string | undefined>;
  const audit = (rc: RouteContext, action: string, target: string): void => ctx.audit.record({ action, actor: rc.principal, target, ip: rc.client.ip, detail: {} });

  return [
    {
      method: 'GET',
      path: AGENT_MEMORY_ROUTES.list,
      profiles,
      auth,
      handler: async (rc): Promise<AgentMemoryList | AgentMemorySearchResult> => {
        const { store } = storeOf(rc);
        const q = query(rc);
        if (q.q !== undefined) {
          const text = q.q.slice(0, 500);
          const limit = Math.min(50, Math.max(1, Number.parseInt(q.limit ?? '20', 10) || 20));
          const hits = await store.search(text, { scope: 'global', limit });
          return { query: text, hits: hits.map(({ scope: _scope, ...hit }) => hit) };
        }
        const withContent = q.content === '1' || q.content === 'true';
        return { items: (await store.records('global')).map((r) => item(r, withContent)) };
      },
    },
    {
      method: 'GET',
      path: AGENT_MEMORY_ROUTES.one,
      profiles,
      auth,
      handler: async (rc): Promise<AgentMemoryItem> => {
        const { store } = storeOf(rc);
        const rec = await store.read('global', nameOf(rc));
        if (!rec) throw notFound('no such memory');
        return item(rec, true);
      },
    },
    {
      method: 'PUT',
      path: AGENT_MEMORY_ROUTES.one,
      profiles,
      auth,
      bodyLimit: AGENT_MEMORY_LIMITS.content * 4 + 16_384,
      handler: async (rc): Promise<AgentMemoryItem> => {
        refuseInIncognito(rc, 'A memory');
        const body = (rc.req.body ?? {}) as Record<string, unknown>;
        const name = nameOf(rc, body.name ?? '');
        const parsed = AgentMemoryPutSchema.safeParse(body);
        if (!parsed.success) {
          const issue = parsed.error.issues[0];
          throw badRequest(`invalid memory: ${issue?.path.join('.') || 'body'}: ${issue?.message ?? 'bad value'}`, issue?.path.join('.') || undefined);
        }
        const input = parsed.data;
        if (input.updated && Date.parse(input.updated) > Date.now() + DAY_MS) throw badRequest('invalid memory: updated is in the future', 'updated');
        const { owner, store } = storeOf(rc);
        const rec = await serial(owner, async () => {
          const existing = await store.read('global', name);
          if (!existing && (await store.list('global')).length >= AGENT_MEMORY_LIMITS.count) {
            throw new ApiError(409, 'quota_exceeded', `you already have ${AGENT_MEMORY_LIMITS.count} memories; delete some first`);
          }
          const validUntil = input.valid_until === undefined ? existing?.validUntil : /^\d{4}-\d{2}-\d{2}$/.test(input.valid_until) ? `${input.valid_until}T23:59:59.999Z` : input.valid_until;
          const supersededBy = input.superseded_by === undefined ? existing?.supersededBy : input.superseded_by;
          await store.write('global', {
            name: existing?.name ?? name, description: input.description, type: input.type, content: input.content,
            ...(input.updated ? { updated: input.updated } : {}),
            ...(validUntil ? { validUntil } : {}),
            ...(supersededBy ? { supersededBy } : {}),
          });
          return store.read('global', existing?.name ?? name);
        });
        if (!rec) throw new ApiError(500, 'internal_error', 'the memory could not be read back');
        audit(rc, 'memory.write', rec.name);
        return item(rec, true);
      },
    },
    {
      method: 'DELETE',
      path: AGENT_MEMORY_ROUTES.one,
      profiles,
      auth,
      handler: async (rc): Promise<{ deleted: boolean }> => {
        refuseInIncognito(rc, 'A memory change');
        const name = nameOf(rc);
        const { owner, store } = storeOf(rc);
        const deleted = await serial(owner, () => store.delete('global', name));
        if (!deleted) throw notFound('no such memory');
        audit(rc, 'memory.delete', name);
        return { deleted };
      },
    },
    // ---- import and export (docs/MEMORY-IMPORT-EXPORT.md) ----
    {
      method: 'GET',
      path: MEMORY_TRANSFER_ROUTES.export,
      profiles,
      auth,
      handler: async (rc): Promise<unknown> => {
        const { store } = storeOf(rc);
        const records = await store.records('global');
        const memories = records.map((r) => ({ name: r.name, description: r.description, type: r.type as AgentMemoryType, content: r.content, ...(r.updated ? { updated: r.updated } : {}) }));
        const q = query(rc);
        const day = new Date().toISOString().slice(0, 10);
        const download = q.download === '1' || q.download === 'true';
        audit(rc, 'memory.export', `${memories.length} memories`);
        if (q.format === 'markdown' || q.format === 'md') {
          void rc.reply.header('Content-Type', 'text/markdown; charset=utf-8');
          if (download) void rc.reply.header('Content-Disposition', attachment(`moonpie-memories-${day}.md`));
          return toMemoryMarkdown(memories);
        }
        if (q.format !== undefined && q.format !== 'json') throw badRequest('format is json or markdown', 'format');
        if (download) void rc.reply.header('Content-Disposition', attachment(`moonpie-memories-${day}.json`));
        return toMoonPieExport(memories, { app: 'Moon-Pie', scope: 'global' });
      },
    },
    {
      method: 'POST',
      path: MEMORY_TRANSFER_ROUTES.preview,
      profiles,
      auth,
      bodyLimit: MEMORY_IMPORT_LIMITS.text * 3 + 65_536,
      handler: async (rc): Promise<MemoryImportPreview> => {
        const parsed = MemoryImportPreviewSchema.safeParse(rc.req.body ?? {});
        if (!parsed.success) throw invalid('import', parsed.error);
        const input = parsed.data;
        const read: ParsedImport =
          'text' in input
            ? parseMemoryImport(input.text, { ...(input.filename ? { filename: input.filename } : {}), ...(input.format ? { format: input.format } : {}) })
            : { format: input.format ?? 'json-list', items: input.items.filter((i) => i.content.trim()), warnings: input.warnings ?? [] };
        return buildImportPreview(read, await storeOf(rc).store.records('global'));
      },
    },
    {
      method: 'POST',
      path: MEMORY_TRANSFER_ROUTES.extract,
      profiles,
      auth,
      generation: true,
      bodyLimit: MEMORY_IMPORT_LIMITS.extract * 4 + 16_384,
      handler: async (rc): Promise<MemoryImportPreview> => {
        const principal = principalOf(rc);
        const parsed = MemoryExtractSchema.safeParse(rc.req.body ?? {});
        if (!parsed.success) throw invalid('extract request', parsed.error);
        const admission = ctx.llm.admit(principal, parsed.data.model, 'interactive');
        const abort = new AbortController();
        rc.reply.raw.once('close', () => {
          if (!rc.reply.raw.writableFinished) abort.abort();
        });
        const result = await ctx.llm.runJson({
          admission,
          requestId: rc.requestId,
          route: MEMORY_TRANSFER_ROUTES.extract,
          kind: 'chat',
          body: {
            messages: [
              { role: 'system', content: MEMORY_EXTRACT_SYSTEM },
              { role: 'user', content: memoryExtractPrompt(parsed.data.text) },
            ],
            temperature: 0,
            max_tokens: 8192,
            reasoning_effort: 'none',
            chat_template_kwargs: { enable_thinking: false },
            response_format: { type: 'json_schema', json_schema: { name: 'memories', strict: true, schema: MEMORY_EXTRACT_SCHEMA } },
          },
          clientIp: rc.client.ip,
          incognito: !!rc.incognito,
          signal: abort.signal,
        });
        const body = result.body as { choices?: { message?: { content?: unknown } }[] } | null;
        const reply = body?.choices?.[0]?.message?.content;
        const items = parseExtractReply(typeof reply === 'string' ? reply : '');
        const warnings = items.length ? [`The model ${admission.model.id} found ${items.length} memor${items.length === 1 ? 'y' : 'ies'}. Check each one: a model can misread or invent.`] : [`The model ${admission.model.id} found no memories in the text. Try the plain-text reader instead (one memory per line).`];
        return buildImportPreview({ format: 'llm', items, warnings }, await storeOf(rc).store.records('global'));
      },
    },
    {
      method: 'POST',
      path: MEMORY_TRANSFER_ROUTES.import,
      profiles,
      auth,
      bodyLimit: MEMORY_IMPORT_LIMITS.items * MEMORY_IMPORT_LIMITS.itemChars + 65_536 > 64 * 1024 * 1024 ? 64 * 1024 * 1024 : MEMORY_IMPORT_LIMITS.items * MEMORY_IMPORT_LIMITS.itemChars + 65_536,
      handler: async (rc): Promise<MemoryImportResult> => {
        refuseInIncognito(rc, 'A memory import');
        const parsed = MemoryImportCommitSchema.safeParse(rc.req.body ?? {});
        if (!parsed.success) throw invalid('import', parsed.error);
        const { items, on_conflict: onConflict } = parsed.data;
        for (const item of items) {
          if (item.updated && Date.parse(item.updated) > Date.now() + DAY_MS) throw badRequest(`invalid import: "${item.name}" is dated in the future`, 'updated');
        }
        const { owner, store } = storeOf(rc);
        const result: MemoryImportResult = await serial(owner, () => store.importMany('global', items, { onConflict, limit: AGENT_MEMORY_LIMITS.count }));
        audit(rc, 'memory.import', `${result.created.length} created, ${result.replaced.length} replaced, ${result.skipped.length} skipped`);
        return result;
      },
    },
  ];
}
