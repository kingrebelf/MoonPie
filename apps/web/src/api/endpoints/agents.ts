/** Projects, agent sessions and fleets (`/api/projects*`, `/api/sessions*`, `/api/fleets*`, `/api/agents/info`). */
import type {
  AgentSession, AgentSessionContext, AgentStreamEvent, AgentTranscript, AgentsInfo, FileContent, FileNode, FileWriteResult, Fleet, FleetCreate, FleetResult, PermissionAnswer,
  HookSpec, Project, ProjectCreate, ProjectHooks, ProjectTemplateInfo, ProjectUpdate, QuestionAnswer, SessionCreate, SessionMessage, SessionMessageResult, SessionPatch, UploadResult,
} from '@moonpie/shared';
import { buildUrl, requestRaw } from '../http';
import { ROUTES, del, get, patch, path, post, put, sig, sseStream } from './core';
import type { CallOptions } from './core';

const filePath = (id: string, file: string): string => `${path(ROUTES.project, { id })}/files/${file.split('/').map(encodeURIComponent).join('/')}`;

export const agents = {
  /** Sandbox state, the policy caps of this credential, tools, templates and running counts. */
  info: (o?: CallOptions) => get<AgentsInfo>(ROUTES.agentsInfo, o),
};

export const projects = {
  list: async (q?: { trash?: boolean }, o?: CallOptions): Promise<Project[]> =>
    (await get<{ projects: Project[] }>(ROUTES.projects, o, q?.trash ? { trash: 1 } : undefined)).projects,
  templates: async (o?: CallOptions): Promise<ProjectTemplateInfo[]> => (await get<{ templates: ProjectTemplateInfo[] }>(ROUTES.projectTemplates, o)).templates,
  create: (body: ProjectCreate) => post<Project>(ROUTES.projects, body),
  get: (id: string, o?: CallOptions) => get<Project>(path(ROUTES.project, { id }), o),
  update: (id: string, body: ProjectUpdate) => patch<Project>(path(ROUTES.project, { id }), body),
  /** Moves the project to the trash; `restore` brings it back until the trash is purged (`purge_after_days` later). */
  remove: (id: string) => del<{ deleted: boolean; purge_after_days: number }>(path(ROUTES.project, { id })),
  restore: (id: string) => post<Project>(path(ROUTES.projectRestore, { id }), {}),
  /** The project's agent hooks (docs/HOOKS.md); only its managers may change them. */
  hooks: (id: string, o?: CallOptions) => get<ProjectHooks>(path(ROUTES.projectHooks, { id }), o),
  setHooks: (id: string, hooks: HookSpec[]) => put<ProjectHooks>(path(ROUTES.projectHooks, { id }), { hooks }),
  /** The file tree below `path` (default: the root), `depth` levels deep (default 2). */
  tree: (id: string, q?: { path?: string; depth?: number }, o?: CallOptions) => get<FileNode>(path(ROUTES.projectTree, { id }), o, { ...q }),
  file: (id: string, file: string, o?: CallOptions) => get<FileContent>(filePath(id, file), o),
  /** URL of the raw bytes (an attachment), for downloads. */
  fileUrl: (id: string, file: string) => buildUrl(filePath(id, file), { raw: 1 }),
  /** The raw bytes of a file (`?raw=1`), whatever its size or type. */
  fileBlob: async (id: string, file: string, o?: CallOptions): Promise<Blob> => (await requestRaw('GET', filePath(id, file), { ...sig(o), query: { raw: 1 }, headers: { Accept: '*/*' } })).blob(),
  /** `ifModifiedAt`: the `modified_at` the edit started from; a file changed since makes the server answer 409. */
  writeFile: (id: string, file: string, content: string, encoding: 'utf8' | 'base64' = 'utf8', ifModifiedAt?: number) =>
    put<FileWriteResult>(filePath(id, file), { content, encoding, ...(ifModifiedAt !== undefined ? { if_modified_at: ifModifiedAt } : {}) }),
  removeFile: (id: string, file: string, recursive = false) => del<{ deleted: boolean }>(filePath(id, file), undefined, recursive ? { recursive: 1 } : undefined),
  /** Extract a zip below `path`. */
  upload: (id: string, zip: Blob | Uint8Array, dir = '') =>
    post<UploadResult>(path(ROUTES.projectUpload, { id }), zip, undefined, { query: { path: dir || undefined }, headers: { 'Content-Type': 'application/zip' } }),
  archiveUrl: (id: string) => path(ROUTES.projectArchive, { id }),
  /** The whole project as a zip. */
  archiveBlob: async (id: string, o?: CallOptions): Promise<Blob> => (await requestRaw('GET', path(ROUTES.projectArchive, { id }), { ...sig(o), headers: { Accept: 'application/zip' } })).blob(),
  /** `archived`: true = only archived, false = only current; omit for both. */
  sessions: async (id: string, q?: { archived?: boolean }, o?: CallOptions): Promise<AgentSession[]> =>
    (await get<{ sessions: AgentSession[] }>(path(ROUTES.projectSessions, { id }), o, q?.archived === undefined ? undefined : { archived: q.archived ? 1 : 0 })).sessions,
  /** With `prompt` the first run starts at once. A `permission_mode` above the credential's cap is refused (403). */
  createSession: (id: string, body: SessionCreate = {}) => post<AgentSession>(path(ROUTES.projectSessions, { id }), body),
};

export const sessions = {
  /** Sessions this credential may see (admins: everyone's). `archived`: true = only archived, false = only current. */
  list: async (q?: { project_id?: string; fleet_id?: string; archived?: boolean }, o?: CallOptions): Promise<AgentSession[]> =>
    (await get<{ sessions: AgentSession[] }>(ROUTES.agentSessions, o, { project_id: q?.project_id, fleet_id: q?.fleet_id, archived: q?.archived === undefined ? undefined : q.archived ? 1 : 0 })).sessions,
  get: (id: string, o?: CallOptions) => get<AgentSession>(path(ROUTES.agentSession, { id }), o),
  update: (id: string, body: SessionPatch) => patch<AgentSession>(path(ROUTES.agentSession, { id }), body),
  remove: (id: string) => del<{ deleted: boolean }>(path(ROUTES.agentSession, { id })),
  /** Starts a run, or steers the one in progress (`delivery` says which). */
  postMessage: (id: string, body: SessionMessage) => post<SessionMessageResult>(path(ROUTES.agentSessionMessages, { id }), body),
  /** A message straight to one worker of a swarm or orchestrator session (it reads it at its next step). */
  messageWorker: (id: string, worker: string, text: string) => post<{ delivered: true }>(path(ROUTES.agentSessionWorkerMessage, { id, worker }), { text }),
  interrupt: (id: string) => post<{ interrupted: boolean; session: AgentSession }>(path(ROUTES.agentSessionInterrupt, { id }), {}),
  answerPermission: (id: string, reqId: string, answer: PermissionAnswer) => post<{ resolved: true }>(path(ROUTES.agentSessionPermission, { id, reqId }), answer),
  answerQuestion: (id: string, reqId: string, answer: QuestionAnswer) => post<{ resolved: true }>(path(ROUTES.agentSessionQuestion, { id, reqId }), answer),
  transcript: (id: string, o?: CallOptions) => get<AgentTranscript>(path(ROUTES.agentSessionTranscript, { id }), o),
  /** The context meter: tokens in context, the estimated split, environment and MCP servers (no model call). */
  context: (id: string, o?: CallOptions) => get<AgentSessionContext>(path(ROUTES.agentSessionContext, { id }), o),
  /**
   * Live events (SSE). The first message is a `session` snapshot. `after` is the last `seq` already applied: the
   * server replays everything later (deltas too while the session is in memory).
   */
  async *events(id: string, o?: CallOptions & { after?: number }): AsyncGenerator<AgentStreamEvent, void, void> {
    for await (const msg of sseStream<AgentStreamEvent>(path(ROUTES.agentSessionEvents, { id }), o, o?.after !== undefined ? { after: o.after } : undefined)) yield msg.data;
  },
};

export const fleets = {
  list: async (o?: CallOptions): Promise<Fleet[]> => (await get<{ fleets: Fleet[] }>(ROUTES.fleets, o)).fleets,
  create: (body: FleetCreate) => post<Fleet>(ROUTES.fleets, body),
  get: (id: string, o?: CallOptions) => get<Fleet>(path(ROUTES.fleet, { id }), o),
  remove: (id: string) => del<{ deleted: boolean }>(path(ROUTES.fleet, { id })),
  cancel: (id: string) => post<Fleet>(path(ROUTES.fleetCancel, { id }), {}),
  /** Runs failed, cancelled and interrupted tasks again, each in a new session. */
  retry: (id: string) => post<Fleet>(path(ROUTES.fleetRetry, { id }), {}),
  results: async (id: string, o?: CallOptions): Promise<FleetResult[]> => (await get<{ results: FleetResult[] }>(path(ROUTES.fleetResults, { id }), o)).results,
  resultsUrl: (id: string) => buildUrl(path(ROUTES.fleetResults, { id }), { format: 'jsonl', download: 1 }),
  /** The results as JSON lines, one `FleetResult` per line. */
  resultsJsonl: async (id: string, o?: CallOptions): Promise<Blob> =>
    (await requestRaw('GET', path(ROUTES.fleetResults, { id }), { ...sig(o), query: { format: 'jsonl' }, headers: { Accept: 'application/x-ndjson' } })).blob(),
  /** SSE: the whole `Fleet`, at most 4 a second; the stream ends when the fleet does. */
  async *events(id: string, o?: CallOptions): AsyncGenerator<Fleet, void, void> {
    for await (const msg of sseStream<{ kind?: 'fleet'; fleet?: Fleet } & Partial<Fleet>>(path(ROUTES.fleetEvents, { id }), o)) {
      const fleet = msg.data.fleet ?? (msg.data as Fleet);
      if (fleet && typeof fleet.id === 'string') yield fleet;
    }
  },
};
