/**
 * IPC channels of the fuller server-projects features (spread into the contract in ./api.ts): project settings
 * (network, sharing, MCP servers), the trash, the file tree and viewer, zip upload and archive download, and the
 * list of server sessions started elsewhere (the web app, Telegram, schedules) that this app can open and follow.
 *
 * Shapes are the server's (`@moonpie/shared` agents.ts) wherever the renderer can use them as they are.
 */
import { z } from 'zod';
import type { AgentSession, FileContent, FileNode, ProjectMcpServer, SandboxNetwork, UploadResult } from '@moonpie/shared';
import type { SessionInfo } from './types.js';

const id = z.string().min(1).max(200);

/** A path inside a project: relative, `/` separated, no `..`, no NUL. Empty = the project root. */
export const ProjectPathSchema = z
  .string()
  .max(4096)
  .refine((p) => isSafeProjectPath(p), { message: 'A path inside the project, without ".." or a leading slash.' });

export function isSafeProjectPath(p: string): boolean {
  if (p.includes('\0') || p.includes('\\')) return false;
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) return false;
  return p.split('/').every((part) => part !== '..' && part !== '.');
}

const KeyIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const NetworkSchema = z.enum(['none', 'egress', 'host']);

export const McpServerInputSchema = z
  .object({
    name: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/, 'Letters, digits, - and _ only (at most 40).'),
    transport: z.enum(['stdio', 'http']),
    command: z.string().min(1).max(500).optional(),
    args: z.array(z.string().max(2000)).max(64).optional(),
    env: z.record(z.string(), z.string().max(4000)).optional(),
    url: z.string().max(2000).optional(),
    headers: z.record(z.string(), z.string().max(4000)).optional(),
    enabled: z.boolean().optional(),
  })
  .refine((s) => (s.transport === 'stdio' ? Boolean(s.command) : Boolean(s.url)), { message: 'stdio servers need a command; http servers need a URL.' });

export const ProjectPatchSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(2000).optional(),
  network: NetworkSchema.optional(),
  shared_with: z.array(KeyIdSchema).max(64).optional(),
  mcp_servers: z.array(McpServerInputSchema).max(32).optional(),
});
export type ProjectPatch = z.infer<typeof ProjectPatchSchema>;

/** Image attached to the first message of a server session (the server takes up to 8). */
export const SessionImageSchema = z.object({
  name: z.string().max(300),
  mimeType: z.string().regex(/^image\/[a-z0-9.+-]+$/i),
  /** Base64 without the `data:` prefix. The server caps one image at 14,000,000 characters. */
  dataBase64: z.string().min(1).max(14_000_000),
});
export type SessionImage = z.infer<typeof SessionImageSchema>;

/** The optional parts of `POST /api/projects/{id}/sessions` the start dialog offers. */
export const ServerSessionOptionsSchema = z.object({
  title: z.string().trim().max(200).optional(),
  systemPrompt: z.string().max(20_000).optional(),
  maxTurns: z.number().int().min(1).max(100_000).optional(),
  tokenBudget: z.number().int().min(1).max(1_000_000_000_000).optional(),
  /** Allow-list of tool names; omitted = every tool the server offers. */
  tools: z.array(z.string().min(1).max(100)).max(200).optional(),
  type: z.enum(['agent', 'orchestrator']).optional(),
  swarm: z.object({ mode: z.enum(['off', 'auto', 'always']), maxSessions: z.number().int().min(1).max(64).optional() }).optional(),
  orchestratorModel: z.string().min(1).max(200).optional(),
  workerModel: z.string().min(1).max(200).optional(),
  images: z.array(SessionImageSchema).max(8).optional(),
});
export type ServerSessionOptions = z.infer<typeof ServerSessionOptionsSchema>;

/** A project as `GET /api/projects/{id}` returns it, with the fields older servers may leave out filled in. */
export interface ServerProjectDetail {
  id: string;
  name: string;
  description: string;
  origin: { type: 'empty' } | { type: 'template'; template: string } | { type: 'git'; url: string };
  owner: string;
  shared_with: string[];
  network: SandboxNetwork;
  size_bytes: number;
  file_count: number;
  over_quota: boolean;
  quota: { max_bytes: number; max_files: number };
  session_count: number;
  mcp_servers: ProjectMcpServer[];
  deleted_at: number | null;
  created_at: number;
  updated_at: number;
}

/** One server session as the list shows it. */
export interface ServerSessionRow {
  id: string;
  project_id: string;
  title: string;
  state: AgentSession['state'];
  model: string;
  owner: string;
  permission_mode: AgentSession['permission_mode'];
  archived: boolean;
  fleet_id: string | null;
  message_count: number;
  total_tokens: number;
  created_at: number;
  updated_at: number;
  type: 'agent' | 'orchestrator';
  incognito: boolean;
  /** Started by this app's own key (or this user): only then may it be messaged, archived or deleted. */
  mine: boolean;
  /** The app's id of the session when this app already follows it. */
  followedId: string | null;
}

export interface BulkResult {
  done: string[];
  failed: { id: string; error: string }[];
}

interface ChannelDef<S extends z.ZodType, R> {
  schema: S;
  readonly __res?: R;
}
function ch<R>() {
  return <S extends z.ZodType>(schema: S): ChannelDef<S, R> => ({ schema });
}

const sp = { serverId: id, projectId: id };

export const serverProjectChannels = {
  'projects.get': ch<ServerProjectDetail>()(z.object({ ...sp, trash: z.boolean().optional() })),
  'projects.update': ch<ServerProjectDetail>()(z.object({ ...sp, patch: ProjectPatchSchema })),
  /** Projects in the trash (`GET /api/projects?trash=1`) and how many days the server keeps them. */
  'projects.trash': ch<{ projects: ServerProjectDetail[] }>()(z.object({ serverId: id })),
  'projects.restore': ch<ServerProjectDetail>()(z.object(sp)),
  'projects.tree': ch<FileNode>()(z.object({ ...sp, path: ProjectPathSchema, depth: z.number().int().min(0).max(8).optional() })),
  'projects.file': ch<FileContent>()(z.object({ ...sp, path: ProjectPathSchema.refine((p) => p !== '', 'Pick a file.') })),
  /** Delete files or folders (folders with everything in them). */
  'projects.removeFiles': ch<BulkResult>()(z.object({ ...sp, paths: z.array(ProjectPathSchema.refine((p) => p !== '', 'Not the project root.')).min(1).max(1000) })),
  /** Save one file through the save dialog; null when cancelled. */
  'projects.downloadFile': ch<{ path: string } | null>()(z.object({ ...sp, path: ProjectPathSchema.refine((p) => p !== '', 'Pick a file.') })),
  /** Pick a zip on this computer and extract it into the project below `path`; null when cancelled. */
  'projects.uploadZip': ch<UploadResult | null>()(z.object({ ...sp, path: ProjectPathSchema })),
  /** Save the whole project as a zip through the save dialog; null when cancelled. */
  'projects.downloadArchive': ch<{ path: string; bytes: number } | null>()(z.object({ ...sp, name: z.string().max(200), sessions: z.boolean().optional() })),
  /** Server sessions (`GET /api/sessions`): of one project, or every one this key may see. */
  'projects.sessions': ch<{ sessions: ServerSessionRow[] }>()(z.object({ serverId: id, projectId: id.optional(), archived: z.boolean().optional() })),
  /** Open a server session in the Sessions screen and follow it (once; a second call returns the same one). */
  'projects.attachSession': ch<SessionInfo>()(z.object({ serverId: id, sessionId: id, projectName: z.string().max(200).optional() })),
  /** Archive, unarchive or delete many server sessions at once. */
  'projects.sessionsBulk': ch<BulkResult>()(z.object({ serverId: id, sessionIds: z.array(id).min(1).max(1000), action: z.enum(['archive', 'unarchive', 'delete']) })),
};
export type ServerProjectChannel = keyof typeof serverProjectChannels;
