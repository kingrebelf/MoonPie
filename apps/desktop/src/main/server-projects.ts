/**
 * The fuller server-projects API (docs/AGENTS.md "Projects" and "Sessions"): project settings, the trash, files,
 * zip upload and archive download, the list of server sessions, bulk actions, and starting a session with every
 * option the server takes. Plain HTTP calls with no Electron in them, so the tests can run them against a fake.
 */
import type { AgentSession, FileContent, FileNode, UploadResult } from '@moonpie/shared';
import type { BulkResult, ProjectPatch, ServerProjectDetail, ServerSessionOptions, ServerSessionRow } from '../shared/server-projects-api.js';
import { isSafeProjectPath } from '../shared/server-projects-api.js';
import { AppError } from './context.js';
import { clientFor, explain, keyIdOf, type ServerAuth } from './server-api.js';

const P = '/api/projects';
/** Largest zip this app sends (the server's own body limit for `/upload` is 512 MB). */
export const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;

/** The server refuses one image over 14,000,000 base64 characters and a `/messages` body over 64 MB. */
export const MAX_IMAGE_CHARS = 14_000_000;
export const MAX_IMAGES_TOTAL_CHARS = 60_000_000;

/**
 * The images of one message that the server will take: at most 8, none over its per-image cap, and together
 * under its body limit. `dropped` counts the ones left out, so the caller can say so.
 */
export function fitImages<T extends { data: string }>(images: readonly T[]): { images: T[]; dropped: number } {
  const out: T[] = [];
  let total = 0;
  for (const img of images) {
    if (out.length >= 8 || img.data.length > MAX_IMAGE_CHARS || total + img.data.length > MAX_IMAGES_TOTAL_CHARS) continue;
    out.push(img);
    total += img.data.length;
  }
  return { images: out, dropped: images.length - out.length };
}

const enc = encodeURIComponent;

/** `a/b c/d.txt` -> `a/b%20c/d.txt`: each segment encoded, the slashes kept. Refuses paths that leave the project. */
export function encodeProjectPath(path: string): string {
  if (!isSafeProjectPath(path)) throw new AppError('invalid_request', 'That path is not inside the project.');
  return path.split('/').filter(Boolean).map(enc).join('/');
}

const num = (v: unknown, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

export function toProjectDetail(raw: unknown): ServerProjectDetail | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Record<string, any>;
  if (typeof p.id !== 'string') return null;
  const origin = p.origin && typeof p.origin === 'object' && typeof p.origin.type === 'string' ? p.origin : { type: 'empty' };
  return {
    id: p.id,
    name: typeof p.name === 'string' ? p.name : p.id,
    description: typeof p.description === 'string' ? p.description : '',
    origin,
    owner: typeof p.owner === 'string' ? p.owner : '',
    shared_with: Array.isArray(p.shared_with) ? p.shared_with.filter((s: unknown): s is string => typeof s === 'string') : [],
    network: p.network === 'none' || p.network === 'host' ? p.network : 'egress',
    size_bytes: num(p.size_bytes),
    file_count: num(p.file_count),
    over_quota: p.over_quota === true,
    quota: { max_bytes: num(p.quota?.max_bytes), max_files: num(p.quota?.max_files) },
    session_count: num(p.session_count),
    mcp_servers: Array.isArray(p.mcp_servers) ? p.mcp_servers.filter((m: any) => m && typeof m.name === 'string' && (m.transport === 'stdio' || m.transport === 'http')) : [],
    deleted_at: typeof p.deleted_at === 'number' ? p.deleted_at : null,
    created_at: num(p.created_at),
    updated_at: num(p.updated_at, num(p.created_at)),
  };
}

/** The actor string the server writes in `owner` for this credential (`key:<id>`), null for a legacy key. */
export function actorOf(auth: ServerAuth): string | null {
  const keyId = keyIdOf(auth.apiKey);
  return keyId ? `key:${keyId}` : null;
}

export function toSessionRow(raw: unknown, me: string | null, followed: (sessionId: string) => string | null): ServerSessionRow | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Partial<AgentSession> & Record<string, any>;
  if (typeof s.id !== 'string' || typeof s.state !== 'string') return null;
  const owner = typeof s.owner === 'string' ? s.owner : '';
  return {
    id: s.id,
    project_id: typeof s.project_id === 'string' ? s.project_id : '',
    title: typeof s.title === 'string' ? s.title : '',
    state: s.state,
    model: typeof s.model === 'string' ? s.model : '',
    owner,
    permission_mode: s.permission_mode === 'auto' || s.permission_mode === 'bypass' ? s.permission_mode : 'ask',
    archived: s.archived === true,
    fleet_id: typeof s.fleet_id === 'string' ? s.fleet_id : null,
    message_count: num(s.message_count),
    total_tokens: num(s.usage?.total_tokens),
    created_at: num(s.created_at),
    updated_at: num(s.updated_at, num(s.created_at)),
    type: s.options?.type === 'orchestrator' ? 'orchestrator' : 'agent',
    incognito: s.incognito === true,
    // A legacy key (no id) cannot tell; let the server decide when it is used.
    mine: me === null || owner === me,
    followedId: followed(s.id),
  };
}

function listOf(res: unknown, key: string): unknown[] {
  if (Array.isArray(res)) return res;
  const v = (res as Record<string, unknown> | null)?.[key];
  return Array.isArray(v) ? v : [];
}

function project(raw: unknown): ServerProjectDetail {
  const p = toProjectDetail(raw) ?? toProjectDetail((raw as { project?: unknown } | null)?.project);
  if (!p) throw new AppError('bad_response', 'The server answered in an unexpected shape.');
  return p;
}

/** Turn the start dialog's choices into the body of `POST /api/projects/{id}/sessions` (SessionCreateSchema). */
export function buildSessionBody(input: { prompt: string; model: string; permissionMode: string; incognito?: boolean; options?: ServerSessionOptions }): Record<string, unknown> {
  const o = input.options ?? {};
  const body: Record<string, unknown> = { model: input.model, permission_mode: input.permissionMode };
  const orchestrator = o.type === 'orchestrator';
  const swarmOn = !orchestrator && o.swarm && o.swarm.mode !== 'off';
  if (input.incognito && (orchestrator || swarmOn)) {
    throw new AppError('invalid_request', 'An incognito session cannot be an orchestrator or run a swarm: their workers keep transcripts. Turn one of them off.');
  }
  if (input.incognito) body.incognito = true;
  else if (o.title?.trim()) body.title = o.title.trim();
  if (o.systemPrompt?.trim()) body.system_prompt = o.systemPrompt.trim();
  if (o.maxTurns) body.max_turns = o.maxTurns;
  if (o.tokenBudget) body.token_budget = o.tokenBudget;
  if (o.tools) body.tools = [...new Set(o.tools)];
  if (orchestrator) {
    body.type = 'orchestrator';
    if (o.orchestratorModel) body.orchestrator_model = o.orchestratorModel;
    if (o.workerModel) body.worker_model = o.workerModel;
  } else if (swarmOn && o.swarm) {
    body.swarm = { mode: o.swarm.mode, ...(o.swarm.maxSessions ? { max_sessions: o.swarm.maxSessions } : {}) };
    if (o.workerModel) body.worker_model = o.workerModel;
  }
  // With images the first message goes to `/messages` (the create route takes text only); see startSession.
  if (!o.images?.length) body.prompt = input.prompt;
  return body;
}

export function serverProjects(auth: ServerAuth) {
  const c = (timeout?: number) => clientFor(auth, timeout);
  const base = (id: string) => `${P}/${enc(id)}`;
  return {
    async get(id: string, trash = false): Promise<ServerProjectDetail> {
      return project(await c().json(`${base(id)}${trash ? '?trash=1' : ''}`));
    },
    async update(id: string, patch: ProjectPatch): Promise<ServerProjectDetail> {
      return project(await c(60_000).json(base(id), { method: 'PATCH', body: patch }));
    },
    async trash(): Promise<ServerProjectDetail[]> {
      return listOf(await c().json(`${P}?trash=1`), 'projects').map(toProjectDetail).filter((p): p is ServerProjectDetail => p !== null);
    },
    async restore(id: string): Promise<ServerProjectDetail> {
      return project(await c(60_000).json(`${base(id)}/restore`, { method: 'POST' }));
    },
    async tree(id: string, path: string, depth = 2): Promise<FileNode> {
      const q = new URLSearchParams({ depth: String(depth) });
      if (path) q.set('path', path);
      encodeProjectPath(path);
      const res = await c(30_000).json<FileNode>(`${base(id)}/tree?${q}`);
      if (!res || typeof res !== 'object' || typeof res.path !== 'string') throw new AppError('bad_response', 'The server sent no file tree.');
      return res;
    },
    async file(id: string, path: string): Promise<FileContent> {
      const res = await c(60_000).json<FileContent>(`${base(id)}/files/${encodeProjectPath(path)}`);
      if (!res || typeof res.content !== 'string') throw new AppError('bad_response', 'The server sent no file content.');
      return res;
    },
    async fileBytes(id: string, path: string): Promise<Uint8Array> {
      const res = await c(300_000).raw(`${base(id)}/files/${encodeProjectPath(path)}?raw=1`, { headers: { accept: 'application/octet-stream' } });
      return new Uint8Array(await res.arrayBuffer());
    },
    async removeFiles(id: string, paths: string[]): Promise<BulkResult> {
      const out: BulkResult = { done: [], failed: [] };
      // Deepest first, so a file inside a folder that is also listed is not reported missing.
      for (const path of [...new Set(paths)].sort((a, b) => b.split('/').length - a.split('/').length)) {
        try {
          await c(60_000).json(`${base(id)}/files/${encodeProjectPath(path)}?recursive=1`, { method: 'DELETE' });
          out.done.push(path);
        } catch (err) {
          out.failed.push({ id: path, error: explain(err) });
        }
      }
      return out;
    },
    async upload(id: string, zip: Uint8Array, path: string): Promise<UploadResult> {
      if (zip.byteLength === 0) throw new AppError('invalid_request', 'That zip file is empty.');
      if (zip.byteLength > MAX_UPLOAD_BYTES) throw new AppError('invalid_request', 'That zip is larger than 512 MB, the most the server accepts in one upload.');
      encodeProjectPath(path);
      const res = await c(600_000).json<UploadResult>(`${base(id)}/upload${path ? `?path=${enc(path)}` : ''}`, { method: 'POST', body: zip, headers: { 'content-type': 'application/zip' } });
      return { files: num(res?.files), bytes: num(res?.bytes), skipped: Array.isArray(res?.skipped) ? res.skipped : [] };
    },
    async archive(id: string, sessions = false): Promise<Uint8Array> {
      const res = await c(600_000).raw(`${base(id)}/archive${sessions ? '?sessions=1' : ''}`, { headers: { accept: 'application/zip' } });
      return new Uint8Array(await res.arrayBuffer());
    },
    async sessions(filter: { projectId?: string; archived?: boolean }, followed: (sessionId: string) => string | null): Promise<ServerSessionRow[]> {
      const q = new URLSearchParams();
      if (filter.projectId) q.set('project_id', filter.projectId);
      if (filter.archived !== undefined) q.set('archived', filter.archived ? '1' : '0');
      const qs = q.toString();
      const res = await c(30_000).json(`/api/sessions${qs ? `?${qs}` : ''}`);
      const me = actorOf(auth);
      return listOf(res, 'sessions')
        .map((r) => toSessionRow(r, me, followed))
        .filter((r): r is ServerSessionRow => r !== null)
        .sort((a, b) => b.updated_at - a.updated_at);
    },
    async session(sessionId: string): Promise<AgentSession> {
      const res = await c().json<AgentSession>(`/api/sessions/${enc(sessionId)}`);
      if (!res || typeof res.id !== 'string') throw new AppError('bad_response', 'The server sent no session.');
      return res;
    },
    async sessionsBulk(ids: string[], action: 'archive' | 'unarchive' | 'delete'): Promise<BulkResult> {
      const out: BulkResult = { done: [], failed: [] };
      for (const sid of [...new Set(ids)]) {
        try {
          if (action === 'delete') await c().json(`/api/sessions/${enc(sid)}`, { method: 'DELETE' });
          else await c().json(`/api/sessions/${enc(sid)}`, { method: 'PATCH', body: { archived: action === 'archive' } });
          out.done.push(sid);
        } catch (err) {
          out.failed.push({ id: sid, error: explain(err) });
        }
      }
      return out;
    },
    /**
     * Start a session with every option. With images the session is created without a prompt and the first
     * message goes to `/messages` with the images; if that fails the empty session is removed again.
     */
    async startSession(projectId: string, input: { prompt: string; model: string; permissionMode: string; incognito?: boolean; options?: ServerSessionOptions }): Promise<{ id: string; title: string; model: string }> {
      const body = buildSessionBody(input);
      const wanted = input.options?.images ?? [];
      if (fitImages(wanted.map((i) => ({ data: i.dataBase64 }))).dropped) {
        // Refuse before creating anything: the server would turn the message away (64 MB body limit).
        throw new AppError('invalid_request', 'Those images are too large for the server together: at most 8, about 10 MB each and 45 MB in all.');
      }
      const res = await c(60_000).json<Record<string, unknown>>(`${base(projectId)}/sessions`, { body });
      const row = (res?.session && typeof res.session === 'object' ? res.session : res) as Record<string, unknown>;
      if (typeof row?.id !== 'string') throw new AppError('bad_response', 'The server started a session but did not return its id.');
      const images = input.options?.images ?? [];
      if (images.length) {
        try {
          await c(180_000).json(`/api/sessions/${enc(row.id)}/messages`, { body: { text: input.prompt, images: images.map((i) => ({ mime_type: i.mimeType, data: i.dataBase64 })) } });
        } catch (err) {
          await c().json(`/api/sessions/${enc(row.id)}`, { method: 'DELETE' }).catch(() => undefined);
          throw new AppError('server_error', `The server did not take the images: ${explain(err)}`);
        }
      }
      return { id: row.id, title: typeof row.title === 'string' ? row.title : '', model: typeof row.model === 'string' ? row.model : input.model };
    },
  };
}
export type ServerProjects = ReturnType<typeof serverProjects>;
