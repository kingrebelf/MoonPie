/**
 * Mock of the caller's memory (the real routes live in apps/server/src/agents/memory-routes.ts,
 * docs/MEMORY-SYNC.md, docs/MEMORY-IMPORT-EXPORT.md):
 *   GET    /api/agents/memory[?content=1]        -> { items }
 *   PUT    /api/agents/memory/item               body { name, description?, type?, content } -> item
 *   DELETE /api/agents/memory/item?name=         -> { deleted }
 *   GET    /api/agents/memory/export?format=     -> Moon-Pie JSON or Markdown
 *   POST   /api/agents/memory/import/preview     -> preview (the shared readers, as the server)
 *   POST   /api/agents/memory/import/extract     -> preview (no LLM here: the text reader stands in)
 *   POST   /api/agents/memory/import             -> { created, replaced, skipped }
 * Per signed-in user, in memory. Register with `registerMemory(router)`.
 */
import {
  AGENT_MEMORY_LIMITS, AGENT_MEMORY_ROUTES, AGENT_MEMORY_TYPES, MEMORY_TRANSFER_ROUTES, buildImportPreview, parseMemoryImport, toMemoryMarkdown, toMoonPieExport,
  type AgentMemoryItem, type AgentMemoryType, type MemoryImportFormat, type MemoryImportResult,
} from '@moonpie/shared';
import { err, json, text, type Router } from './router';
import { mockState } from './state';

interface Mem {
  name: string;
  description: string;
  type: AgentMemoryType;
  content: string;
  updated: string;
}

const SEED: Mem[] = [
  { name: 'Editor', description: 'Uses vim keys everywhere', type: 'user', content: 'Uses vim keys in every editor and the terminal.', updated: '2026-10-02T09:00:00.000Z' },
  { name: 'Short answers', description: 'Prefers short answers with code', type: 'feedback', content: 'Prefers short answers, with a code example when it helps. No emoji.', updated: '2026-11-12T18:30:00.000Z' },
  { name: 'Home server', description: 'Runs Moon-Pie on four V100s', type: 'project', content: 'Runs Moon-Pie on an HP ML350 with four V100 GPUs.', updated: '2026-11-20T08:15:00.000Z' },
];

const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'memory';
const typeOf = (t: unknown): AgentMemoryType => ((AGENT_MEMORY_TYPES as readonly string[]).includes(String(t)) ? (t as AgentMemoryType) : 'project');
const item = (m: Mem, withContent: boolean): AgentMemoryItem => ({ name: m.name, description: m.description, type: m.type, file: `${slug(m.name)}.md`, updated: m.updated, hash: slug(m.name + m.content).slice(0, 32).padEnd(32, '0'), ...(withContent ? { content: m.content } : {}) });

export function registerMemory(router: Router): void {
  const byUser = new Map<string, Map<string, Mem>>();
  const mine = (): Map<string, Mem> | null => {
    const user = mockState.user;
    if (!user) return null;
    let rows = byUser.get(user.id);
    if (!rows) byUser.set(user.id, (rows = new Map(SEED.map((m) => [m.name.toLowerCase(), { ...m }]))));
    return rows;
  };
  const signedOut = () => err(401, 'unauthorized', 'your session has expired; sign in again');
  const all = (rows: Map<string, Mem>) => [...rows.values()].sort((a, b) => a.name.localeCompare(b.name));

  router.get(AGENT_MEMORY_ROUTES.list, (ctx) => {
    const rows = mine();
    if (!rows) return signedOut();
    return json({ items: all(rows).map((m) => item(m, ctx.query.get('content') === '1')) });
  });
  router.put(AGENT_MEMORY_ROUTES.one, (ctx) => {
    const rows = mine();
    if (!rows) return signedOut();
    const name = String(ctx.body.name ?? '').trim();
    if (!name || name.length > AGENT_MEMORY_LIMITS.name) return err(400, 'invalid_request', 'invalid memory name', undefined, 'name');
    if (typeof ctx.body.content !== 'string') return err(400, 'invalid_request', 'invalid memory: content: required', undefined, 'content');
    const m: Mem = { name: rows.get(name.toLowerCase())?.name ?? name, description: String(ctx.body.description ?? ''), type: typeOf(ctx.body.type), content: ctx.body.content, updated: new Date().toISOString() };
    rows.set(name.toLowerCase(), m);
    return json(item(m, true));
  });
  router.delete(AGENT_MEMORY_ROUTES.one, (ctx) => {
    const rows = mine();
    if (!rows) return signedOut();
    const key = (ctx.query.get('name') ?? '').toLowerCase();
    if (!rows.delete(key)) return err(404, 'not_found', 'no such memory');
    return json({ deleted: true });
  });
  router.get(MEMORY_TRANSFER_ROUTES.export, (ctx) => {
    const rows = mine();
    if (!rows) return signedOut();
    const list = all(rows);
    const format = ctx.query.get('format') ?? 'json';
    if (format === 'markdown') return text(toMemoryMarkdown(list), 'text/markdown; charset=utf-8');
    return json(toMoonPieExport(list, { app: 'Moon-Pie', scope: 'global' }));
  });
  const preview = (body: Record<string, unknown>, llm: boolean) => {
    const rows = mine();
    if (!rows) return signedOut();
    const parsed =
      typeof body.text === 'string'
        ? parseMemoryImport(body.text, { ...(typeof body.filename === 'string' ? { filename: body.filename } : {}), ...(typeof body.format === 'string' ? { format: body.format as MemoryImportFormat } : {}) })
        : { format: (typeof body.format === 'string' ? body.format : 'json-list') as MemoryImportFormat, items: Array.isArray(body.items) ? (body.items as { content: string }[]) : [], warnings: Array.isArray(body.warnings) ? (body.warnings as string[]) : [] };
    if (llm) {
      parsed.format = 'llm';
      parsed.warnings.push('Demo: no language model here, the text was split line by line.');
    }
    return json(buildImportPreview(parsed, all(rows)));
  };
  router.post(MEMORY_TRANSFER_ROUTES.preview, (ctx) => preview(ctx.body, false));
  router.post(MEMORY_TRANSFER_ROUTES.extract, (ctx) => preview(ctx.body, true));
  router.post(MEMORY_TRANSFER_ROUTES.import, (ctx) => {
    const rows = mine();
    if (!rows) return signedOut();
    const items = Array.isArray(ctx.body.items) ? (ctx.body.items as Mem[]) : [];
    if (!items.length) return err(400, 'invalid_request', 'invalid import: items: at least one', undefined, 'items');
    const mode = ctx.body.on_conflict ?? 'rename';
    const out: MemoryImportResult = { created: [], replaced: [], skipped: [] };
    for (const i of items) {
      let name = String(i.name);
      const clash = rows.has(name.toLowerCase());
      if (clash && mode === 'skip') {
        out.skipped.push({ name, reason: 'a memory of that name exists' });
        continue;
      }
      if (clash && mode === 'rename') for (let n = 2; rows.has(name.toLowerCase()); n++) name = `${String(i.name).slice(0, 40)} (import ${n})`;
      rows.set(name.toLowerCase(), { name, description: String(i.description ?? ''), type: typeOf(i.type), content: String(i.content), updated: i.updated ?? new Date().toISOString() });
      (clash && mode === 'replace' ? out.replaced : out.created).push(name);
    }
    return json(out);
  });
}
