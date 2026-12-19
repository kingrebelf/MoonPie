/**
 * The MCP tools (docs/MCP.md). Built per request for the caller: a tool is offered only when this listener has its
 * route and the credential may call it, and there is one `generate_*` tool per installed generator, with that
 * generator's own request schema. Everything else Moon-Pie does is reachable through `search_api`, `describe_api`
 * and `call_api`.
 */
import { z } from 'zod';
import { FRONTIER_ROUTES, MCP_PATH, type CapabilitiesResponse, type CapabilityEntry, type CapabilityKind, type JobFile, type JobView } from '@moonpie/shared';
import type { AppContext, ServerExtension } from '../context.js';
import { ApiError } from '../http/errors.js';
import { buildOpenApi, principalMayCall } from '../http/openapi.js';
import { KIND_CREATE_ROUTES } from '../http/openapi-meta.js';
import { Caller, errorText, parseJson, type Answer, type Method } from './caller.js';

export type Content =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'audio'; data: string; mimeType: string };

export interface ToolOutput {
  content: Content[];
  isError?: boolean;
}

export interface ToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpTool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: ToolAnnotations;
  run(args: Record<string, unknown>, caller: Caller): Promise<ToolOutput>;
}

export interface McpOptions {
  /** `settings.mcp.call_api`. */
  callApi: boolean;
}

/** Largest file a tool returns inline (base64 in the answer). Bigger ones come back as a link. */
export const INLINE_BYTES = 4 * 1024 * 1024;
/** Longest text a tool returns; longer answers are cut with a note. */
export const MAX_TEXT = 60_000;
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);
/** Default and longest wait of the generator and job tools, seconds. Codex's default tool timeout is 60 s. */
const DEFAULT_WAIT_S = 45;
const MAX_WAIT_S = 600;

/** Tool name of each generator kind; a kind not named here gets `generate_<kind>`. */
const KIND_TOOL: Partial<Record<CapabilityKind, string>> = {
  image: 'generate_image',
  cutout: 'remove_background',
  upscale: 'upscale_image',
  '3d': 'image_to_3d',
  sound: 'generate_sound',
  music: 'generate_music',
  video: 'generate_video',
  voice: 'generate_speech',
  render: 'render_scene',
};

function text(value: string): Content {
  return { type: 'text', text: value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}\n… (cut: ${value.length - MAX_TEXT} more characters)` : value };
}

function json(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function schemaOf(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _dialect, ...body } = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
  return body;
}

function parse<T>(schema: z.ZodType<T>, args: Record<string, unknown>): T {
  const result = schema.safeParse(args);
  if (!result.success) {
    const issues = result.error.issues.slice(0, 5).map((issue) => `${issue.path.join('.') || '(arguments)'}: ${issue.message}`);
    throw new ApiError(400, 'invalid_request', `invalid arguments: ${issues.join('; ')}`);
  }
  return result.data;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
  });
}

function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const WaitSeconds = z.number().int().min(0).max(MAX_WAIT_S);

/** Poll a job (1, 2, 3, then every 5 seconds) until it ends, the wait is over or the client leaves. */
async function waitForJob(caller: Caller, id: string, waitS: number, first?: JobView): Promise<JobView> {
  let job = first ?? (await caller.json<JobView>('GET', `/v1/jobs/${encodeURIComponent(id)}`));
  const deadline = Date.now() + waitS * 1000;
  let step = 1;
  while (!TERMINAL.has(job.state) && Date.now() < deadline && !caller.signal.aborted) {
    await sleep(Math.min(step, 5) * 1000, caller.signal);
    step += 1;
    if (caller.signal.aborted) break;
    job = await caller.json<JobView>('GET', `/v1/jobs/${encodeURIComponent(id)}`);
  }
  return job;
}

/** A job as an agent needs it: state, what to do next, files as links, and the result's thumbnail when there is one. */
async function jobOutput(caller: Caller, job: JobView, preview: boolean): Promise<ToolOutput> {
  const lines: string[] = [];
  const pct = Math.round((job.progress ?? 0) * 100);
  lines.push(`Job ${job.id} (${job.kind}, model ${job.model}): ${job.state}${job.state === 'running' ? ` ${pct}%` : ''}${job.message ? ` - ${job.message}` : ''}`);
  if (job.state === 'queued' || job.state === 'loading') {
    if (job.queue_position) lines.push(`Queue position ${job.queue_position}.`);
    if (job.waiting_reason) lines.push(`Waiting: ${job.waiting_reason}.`);
  }
  if (job.error) lines.push(`Error ${job.error.code}: ${job.error.message}`);
  if (!TERMINAL.has(job.state)) lines.push(`Not finished yet. Call get_job with {"id": "${job.id}", "wait_seconds": ${DEFAULT_WAIT_S}} to wait for it (cancel_job stops it).`);
  const files: JobFile[] = job.files ?? [];
  if (files.length) {
    lines.push('', 'Files (fetch with get_job_file, or download with the same API key as Bearer token):');
    for (const file of files) lines.push(`- ${file.name} (${file.mime}, ${sizeText(file.bytes)}): ${caller.link(`/v1/jobs/${job.id}/files/${encodeURIComponent(file.name)}`)}`);
  }
  const links = (['result_url', 'glb_url', 'audio_url', 'video_url', 'poster_url'] as const).filter((key) => typeof job[key] === 'string');
  if (links.length) {
    lines.push('', 'Links:');
    for (const key of links) lines.push(`- ${key}: ${caller.link(job[key] as string)}`);
  }
  const compact = {
    id: job.id, kind: job.kind, model: job.model, state: job.state, progress: job.progress, name: job.name, params: job.params,
    metadata: job.metadata, error: job.error, created_at: job.created_at, started_at: job.started_at, finished_at: job.finished_at, parent_id: job.parent_id,
  };
  const content: Content[] = [text(`${lines.join('\n')}\n\n${json(compact)}`)];
  if (preview && job.state === 'succeeded' && job.has_thumb && job.thumb_url) {
    try {
      const thumb = await caller.request('GET', job.thumb_url.replace(/^https?:\/\/[^/]+/, ''));
      if (thumb.status < 300 && thumb.type.startsWith('image/') && thumb.type !== 'image/svg+xml' && thumb.body.length <= INLINE_BYTES) {
        content.push({ type: 'image', data: thumb.body.toString('base64'), mimeType: thumb.type });
      }
    } catch {
      // A preview is a nicety; the links above are the result.
    }
  }
  return { content, ...(job.state === 'failed' ? { isError: true } : {}) };
}

/** A file answer as MCP content: images and audio inline when small, text and JSON as text, the rest as a link. */
function fileContent(caller: Caller, answer: Answer, url: string, label: string): Content[] {
  const size = answer.body.length;
  if (answer.type.startsWith('image/') && answer.type !== 'image/svg+xml' && size <= INLINE_BYTES) {
    return [text(`${label} (${answer.type}, ${sizeText(size)}):`), { type: 'image', data: answer.body.toString('base64'), mimeType: answer.type }];
  }
  if (answer.type.startsWith('audio/') && size <= INLINE_BYTES) {
    return [text(`${label} (${answer.type}, ${sizeText(size)}):`), { type: 'audio', data: answer.body.toString('base64'), mimeType: answer.type }];
  }
  if (answer.type.startsWith('text/') || answer.type === 'application/json' || answer.type === 'image/svg+xml' || answer.type.endsWith('+json')) {
    return [text(`${label} (${answer.type}, ${sizeText(size)}):\n${answer.body.toString('utf8')}`)];
  }
  return [text(`${label}: ${answer.type || 'binary'}, ${sizeText(size)}. Too large or not viewable inline; download it with the same API key:\ncurl -H "Authorization: Bearer $MOONPIE_API_KEY" -o '${label.replace(/'/g, '')}' '${caller.link(url)}'`)];
}

// ---- the named tools --------------------------------------------------------------------------------------------

const Empty = z.object({}).strict();

function whoamiTool(): McpTool {
  return {
    name: 'whoami',
    title: 'Who am I',
    description: 'Start here. Says which Moon-Pie credential this is, its scopes (what it may do: llm, images, 3d, sound, video, voice, agents, projects, admin...), its limits, and the server version. Read-only.',
    inputSchema: schemaOf(Empty),
    annotations: { title: 'Who am I', readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    run: async (_args, caller) => ({ content: [text(json(await caller.json('GET', '/api/auth/whoami')))] }),
  };
}

function listModelsTool(): McpTool {
  return {
    name: 'list_models',
    title: 'List chat models',
    description: 'The language models this key may use with `chat` (OpenAI-style list: id, owned_by, and whether each is loaded). Read-only.',
    inputSchema: schemaOf(Empty),
    annotations: { title: 'List chat models', readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    run: async (_args, caller) => ({ content: [text(json(await caller.json('GET', '/v1/models')))] }),
  };
}

const ChatArgs = z
  .object({
    prompt: z.string().optional().describe('The user message. Give this or `messages`.'),
    messages: z
      .array(z.object({ role: z.enum(['system', 'user', 'assistant']), content: z.string() }))
      .optional()
      .describe('The whole conversation, OpenAI style. Give this or `prompt`.'),
    system: z.string().optional().describe('A system prompt put before the messages.'),
    model: z.string().optional().describe('Model id from list_models; default: the server\'s default model.'),
    max_tokens: z.number().int().min(1).max(131_072).optional().describe('Longest answer, tokens.'),
    temperature: z.number().min(0).max(2).optional(),
    json: z.boolean().optional().describe('Ask for a JSON object as the answer (response_format json_object).'),
  })
  .strict();

function chatTool(): McpTool {
  return {
    name: 'chat',
    title: 'Chat with a local model',
    description:
      'Ask one of Moon-Pie\'s own language models (running on the owner\'s GPUs, private, no per-token cost) and get its answer. Good for drafting, summarising, classifying or a second opinion. Give `prompt` (one message) or `messages` (a conversation). Returns the answer text, then the model and token usage.',
    inputSchema: schemaOf(ChatArgs),
    annotations: { title: 'Chat with a local model', readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    run: async (raw, caller) => {
      const args = parse(ChatArgs, raw);
      const messages = [...(args.system ? [{ role: 'system', content: args.system }] : []), ...(args.messages ?? []), ...(args.prompt ? [{ role: 'user', content: args.prompt }] : [])];
      if (!messages.some((message) => message.role === 'user')) throw new ApiError(400, 'invalid_request', 'give `prompt` or `messages` with at least one user message');
      const body: Record<string, unknown> = { messages, stream: false };
      if (args.model) body.model = args.model;
      if (args.max_tokens) body.max_tokens = args.max_tokens;
      if (args.temperature !== undefined) body.temperature = args.temperature;
      if (args.json) body.response_format = { type: 'json_object' };
      const answer = await caller.json<{ model?: string; choices?: { message?: { content?: string | null; reasoning_content?: string | null }; finish_reason?: string }[]; usage?: unknown }>('POST', '/v1/chat/completions', body);
      const choice = answer.choices?.[0];
      const reply = choice?.message?.content ?? '';
      return { content: [text(reply || '(empty answer)'), text(`model: ${answer.model ?? '?'}, finish: ${choice?.finish_reason ?? '?'}, usage: ${JSON.stringify(answer.usage ?? {})}`)] };
    },
  };
}

function listGeneratorsTool(): McpTool {
  return {
    name: 'list_generators',
    title: 'List generators',
    description:
      'What Moon-Pie can make right now: each installed generator (image, cutout, 3D, sound, music, video, voice...) with its model, whether this key may use it, whether it is loaded (`state`, `wait_s` before a job can start when cold), typical run time, defaults and limits. Each usable one also has its own generate_* tool. Read-only.',
    inputSchema: schemaOf(Empty),
    annotations: { title: 'List generators', readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    run: async (_args, caller) => {
      const caps = await caller.json<CapabilitiesResponse>('GET', '/v1/capabilities');
      const rows = caps.generators.map((g) => ({
        kind: g.kind, tool: KIND_TOOL[g.kind] ?? `generate_${g.kind}`, title: g.title, allowed: g.allowed, state: g.state, wait_s: g.wait_s, run_s: g.run_s, gpus: g.gpus,
        detail: g.detail, defaults: g.defaults, limits: g.limits, ...(g.presets ? { presets: Object.keys(g.presets) } : {}), ...(g.engines ? { engines: g.engines.map((engine) => engine.id) } : {}),
      }));
      return { content: [text(json({ scopes: caps.scopes, version: caps.version, generators: rows }))] };
    },
  };
}

function generatorTool(entry: CapabilityEntry, route: string): McpTool {
  const [method, path] = route.split(' ') as [Method, string];
  const name = KIND_TOOL[entry.kind] ?? `generate_${entry.kind.replace(/[^a-z0-9_]/gi, '_')}`;
  const sync = entry.kind === 'voice';
  const schema: Record<string, unknown> = JSON.parse(JSON.stringify(entry.job_schema ?? {})) as Record<string, unknown>;
  if (schema.type === undefined) schema.type = 'object';
  const properties = { ...((schema.properties as Record<string, unknown> | undefined) ?? {}) };
  if (!sync) {
    properties.wait_seconds = { type: 'integer', minimum: 0, maximum: MAX_WAIT_S, default: DEFAULT_WAIT_S, description: 'Seconds to wait for the job to finish before answering (0: answer at once with the queued job). Not sent to the generator.' };
  }
  schema.properties = properties;
  delete schema.$schema;
  const facts = [
    `${entry.title} (model ${entry.model}${entry.licence ? `, licence ${entry.licence}` : ''}).`,
    entry.detail ? `${entry.detail}.`.replace(/\.\.$/, '.') : '',
    `Now: ${entry.state}${entry.wait_s > 0 ? `, about ${entry.wait_s} s before a job can start` : ''}; a default job runs about ${entry.run_s} s on ${entry.gpus} GPU${entry.gpus === 1 ? '' : 's'}.`,
    Object.keys(entry.limits ?? {}).length ? `Limits: ${JSON.stringify(entry.limits)}.` : '',
    entry.presets ? `Presets: ${Object.keys(entry.presets).join(', ')}.` : '',
    entry.engines?.length ? `Engines: ${entry.engines.map((engine) => engine.id).join(', ')}.` : '',
    entry.voices?.length ? `Some voices: ${entry.voices.slice(0, 12).join(', ')} (list_voices via call_api GET /v1/audio/voices for all).` : '',
  ].filter(Boolean);
  const how = sync
    ? 'Returns the speech audio inline.'
    : `Creates a ${entry.kind} job on the GPUs and waits up to wait_seconds for it; returns the job, links to its files and a preview picture when there is one. If it is still running, call get_job with wait_seconds. Fetch a file with get_job_file.`;
  return {
    name,
    title: `${entry.kind === 'voice' ? 'Speak' : 'Generate'}: ${entry.title}`,
    description: `${({ image: 'Make a picture from a text prompt.', cutout: 'Remove the background of an image (transparent PNG).', upscale: 'Enlarge a finished image 2x to 8x (up to 8192 px) as a new image; pass image_id.', '3d': 'Turn an image into a textured 3D model (GLB).', sound: 'Make a sound effect from a text description.', music: 'Make a piece of music (with or without lyrics).', video: 'Make a short video clip from a prompt (and optionally a start image).', voice: 'Turn text into speech.' } as Partial<Record<CapabilityKind, string>>)[entry.kind] ?? `Run the ${entry.kind} generator.`} ${how} The arguments are the generator's own request fields (${method} ${path}); leave out what you do not need, the defaults are good. ${facts.join(' ')}`,
    inputSchema: schema,
    annotations: { title: `${entry.title}`, readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: async (raw, caller) => {
      const { wait_seconds: wait, ...body } = raw;
      if (sync) {
        const answer = await caller.request(method, path, body);
        if (answer.status >= 400) throw new ApiError(answer.status, 'upstream_error', errorText(answer.status, parseJson(answer.body), answer.body));
        return { content: fileContent(caller, answer, path, `speech.${answer.type.split('/')[1] ?? 'audio'}`) };
      }
      const waited = WaitSeconds.safeParse(wait ?? DEFAULT_WAIT_S);
      if (!waited.success) throw new ApiError(400, 'invalid_request', `wait_seconds must be a whole number from 0 to ${MAX_WAIT_S}`);
      const waitS = waited.data;
      const created = await caller.json<JobView>(method, path, body);
      if (!created || typeof created.id !== 'string') return { content: [text(json(created))] };
      const job = waitS > 0 ? await waitForJob(caller, created.id, waitS, created) : created;
      return jobOutput(caller, job, true);
    },
  };
}

const JobArgs = z
  .object({
    id: z.string().min(1).describe('The job id (from a generate_* tool or list_jobs).'),
    wait_seconds: WaitSeconds.optional().describe(`Wait up to this many seconds for the job to finish (default 0: answer at once; at most ${MAX_WAIT_S}).`),
    preview: z.boolean().optional().describe('Attach the result\'s thumbnail when it has one (default true).'),
  })
  .strict();

function getJobTool(): McpTool {
  return {
    name: 'get_job',
    title: 'Get a job',
    description: 'A generation job: its state (queued, loading, running, succeeded, failed, cancelled), progress, queue position, error, and when done its files as links plus a preview picture. With wait_seconds it waits for the job to finish first. Read-only.',
    inputSchema: schemaOf(JobArgs),
    annotations: { title: 'Get a job', readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    run: async (raw, caller) => {
      const args = parse(JobArgs, raw);
      const job = await waitForJob(caller, args.id, args.wait_seconds ?? 0);
      return jobOutput(caller, job, args.preview !== false);
    },
  };
}

const ListJobsArgs = z
  .object({
    kind: z.string().optional().describe('Only this kind: image, cutout, 3d, sound, music, video, voice...'),
    state: z.enum(['queued', 'loading', 'running', 'succeeded', 'failed', 'cancelled']).optional(),
    q: z.string().optional().describe('Search the prompts and names.'),
    favorites: z.boolean().optional().describe('Only starred jobs.'),
    limit: z.number().int().min(1).max(100).optional().describe('Default 20.'),
    offset: z.number().int().min(0).optional(),
  })
  .strict();

function listJobsTool(): McpTool {
  return {
    name: 'list_jobs',
    title: 'List jobs',
    description: 'Recent generation jobs this key may see, newest first, one line each (id, kind, state, name or prompt). Use it to find earlier results or to check before making something again. Read-only.',
    inputSchema: schemaOf(ListJobsArgs),
    annotations: { title: 'List jobs', readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    run: async (raw, caller) => {
      const args = parse(ListJobsArgs, raw);
      const query = new URLSearchParams();
      if (args.kind) query.set('kind', args.kind);
      if (args.state) query.set('state', args.state);
      if (args.q) query.set('q', args.q);
      if (args.favorites) query.set('favorites', '1');
      query.set('limit', String(args.limit ?? 20));
      if (args.offset) query.set('offset', String(args.offset));
      const list = await caller.json<{ total: number; jobs: JobView[] }>('GET', `/v1/jobs?${query.toString()}`);
      const lines = list.jobs.map((job) => {
        const prompt = typeof job.params?.prompt === 'string' ? job.params.prompt : '';
        const label = (job.name ?? prompt).replace(/\s+/g, ' ').slice(0, 100);
        return `- ${job.id}  ${job.kind}  ${job.state}  ${new Date(job.created_at * 1000).toISOString().slice(0, 16)}Z  ${label}`;
      });
      return { content: [text(`${list.total} job(s) in all; showing ${list.jobs.length}.\n${lines.join('\n')}`)] };
    },
  };
}

const CancelArgs = z.object({ id: z.string().min(1).describe('The job id.') }).strict();

function cancelJobTool(): McpTool {
  return {
    name: 'cancel_job',
    title: 'Cancel a job',
    description: 'Stop a queued or running generation job (a queued one leaves the queue; a running one is told to stop). The job and any files it made are kept.',
    inputSchema: schemaOf(CancelArgs),
    annotations: { title: 'Cancel a job', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    run: async (raw, caller) => {
      const args = parse(CancelArgs, raw);
      const job = await caller.json<JobView>('POST', `/v1/jobs/${encodeURIComponent(args.id)}/cancel`);
      return jobOutput(caller, job, false);
    },
  };
}

const FileArgs = z
  .object({
    id: z.string().min(1).describe('The job id.'),
    name: z.string().min(1).optional().describe('An output file name from get_job (default: the main result).'),
  })
  .strict();

function getJobFileTool(): McpTool {
  return {
    name: 'get_job_file',
    title: 'Get a job\'s file',
    description: `A job's output file. Images and audio up to ${INLINE_BYTES / 1024 / 1024} MB come back inline (you can look at or listen to them), text and JSON as text; larger or binary files (video, GLB, zip) as a download link with a curl command. Read-only.`,
    inputSchema: schemaOf(FileArgs),
    annotations: { title: 'Get a job\'s file', readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    run: async (raw, caller) => {
      const args = parse(FileArgs, raw);
      const id = encodeURIComponent(args.id);
      // Too big to hold for an inline answer: say where it is instead of reading it.
      if (args.name) {
        const job = await caller.json<JobView>('GET', `/v1/jobs/${id}`);
        const file = job.files?.find((candidate) => candidate.name === args.name);
        if (!file) throw new ApiError(404, 'not_found', `job ${args.id} has no file "${args.name}"; its files: ${(job.files ?? []).map((candidate) => candidate.name).join(', ') || 'none yet'}`);
        const url = `/v1/jobs/${id}/files/${args.name.split('/').map(encodeURIComponent).join('/')}`;
        const viewable = file.mime.startsWith('image/') || file.mime.startsWith('audio/') || file.mime.startsWith('text/') || file.mime.includes('json');
        if (!viewable || file.bytes > INLINE_BYTES) {
          return { content: [text(`${file.name}: ${file.mime}, ${sizeText(file.bytes)}. Too large or not viewable inline; download it with the same API key:\ncurl -H "Authorization: Bearer $MOONPIE_API_KEY" -o '${file.name.replace(/'/g, '')}' '${caller.link(url)}'`)] };
        }
        const answer = await caller.request('GET', url);
        if (answer.status >= 400) throw new ApiError(answer.status, 'upstream_error', errorText(answer.status, parseJson(answer.body), answer.body));
        return { content: fileContent(caller, answer, url, file.name) };
      }
      const job = await caller.json<JobView>('GET', `/v1/jobs/${id}`);
      if (job.state !== 'succeeded') throw new ApiError(409, 'conflict', `job ${args.id} is ${job.state}; it has no result yet`);
      const main = job.files?.[0];
      if (main && (main.bytes > INLINE_BYTES || !(main.mime.startsWith('image/') || main.mime.startsWith('audio/') || main.mime.startsWith('text/') || main.mime.includes('json')))) {
        return { content: [text(`${main.name}: ${main.mime}, ${sizeText(main.bytes)}. Too large or not viewable inline; download it with the same API key:\ncurl -H "Authorization: Bearer $MOONPIE_API_KEY" -o '${main.name.replace(/'/g, '')}' '${caller.link(`/v1/jobs/${id}/result`)}'`)] };
      }
      const answer = await caller.request('GET', `/v1/jobs/${id}/result`);
      if (answer.status >= 400) throw new ApiError(answer.status, 'upstream_error', errorText(answer.status, parseJson(answer.body), answer.body));
      return { content: fileContent(caller, answer, `/v1/jobs/${id}/result`, main?.name ?? 'result') };
    },
  };
}

// ---- the whole API ------------------------------------------------------------------------------------------------

interface Operation {
  method: string;
  path: string;
  summary: string;
  description: string;
  tag: string;
  auth: string;
  stream: boolean;
  operation: Record<string, unknown>;
}

/** The OpenAPI operations this caller may call on this listener. */
function operations(ctx: AppContext, caller: Caller, generators: readonly CapabilityEntry[]): { ops: Operation[]; doc: Record<string, unknown> } {
  const doc = buildOpenApi(caller.routes, { version: ctx.version, profile: caller.profile, generators: generators.filter((entry) => entry.allowed), only: caller.principal });
  const ops: Operation[] = [];
  for (const [path, methods] of Object.entries((doc.paths ?? {}) as Record<string, Record<string, Record<string, unknown>>>)) {
    for (const [method, operation] of Object.entries(methods)) {
      const auth = operation['x-moonpie-auth'] as { kind?: string; scopes?: string[] } | undefined;
      ops.push({
        method: method.toUpperCase(),
        path,
        summary: String(operation.summary ?? ''),
        description: String(operation.description ?? ''),
        tag: String((operation.tags as string[] | undefined)?.[0] ?? ''),
        auth: auth?.scopes?.length ? auth.scopes.join('|') : (auth?.kind ?? ''),
        stream: operation['x-moonpie-stream'] === true,
        operation,
      });
    }
  }
  return { ops, doc };
}

const SearchArgs = z
  .object({
    query: z.string().optional().describe('Words to look for in the paths, summaries and sections (e.g. "pool gpu", "voice clone", "library collections"). Leave out to get the sections.'),
    section: z.string().optional().describe('Only this section (a name from the list without a query).'),
    limit: z.number().int().min(1).max(200).optional().describe('Default 40.'),
  })
  .strict();

const DescribeArgs = z
  .object({
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
    path: z.string().min(1).describe('As search_api lists it, e.g. /v1/jobs/{id}.'),
  })
  .strict();

const CallArgs = z
  .object({
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
    path: z.string().min(1).startsWith('/').describe('The concrete path, parameters filled in: /v1/jobs/img_abc123, /api/pool, /v1/library?limit=10.'),
    query: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe('Query parameters, added to the path.'),
    body: z.unknown().optional().describe('JSON request body (POST, PUT, PATCH).'),
  })
  .strict();

function apiTools(ctx: AppContext, generators: () => readonly CapabilityEntry[], options: McpOptions): McpTool[] {
  const tools: McpTool[] = [
    {
      name: 'search_api',
      title: 'Search the Moon-Pie API',
      description:
        'Find any Moon-Pie feature that has no tool of its own: the GPU pool, model library and downloads, the media library and collections, agents and projects, recipes, Cast, Showrunner, radio, schedules, webhooks, settings and more. Lists the routes this key may call (METHOD path, summary, scope). Without a query it lists the sections. Then describe_api for the fields, and call_api to run it. Read-only.',
      inputSchema: schemaOf(SearchArgs),
      annotations: { title: 'Search the Moon-Pie API', readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      run: async (raw, caller) => {
        const args = parse(SearchArgs, raw);
        const { ops } = operations(ctx, caller, generators());
        if (!args.query && !args.section) {
          const sections = new Map<string, number>();
          for (const op of ops) sections.set(op.tag, (sections.get(op.tag) ?? 0) + 1);
          const lines = [...sections.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([name, count]) => `- ${name} (${count})`);
          return { content: [text(`${ops.length} routes this key may call, by section. Search with {"query": "..."} or {"section": "..."}.\n${lines.join('\n')}`)] };
        }
        const words = (args.query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
        const scored = ops
          .filter((op) => !args.section || op.tag.toLowerCase() === args.section.toLowerCase())
          .map((op) => {
            const hay = `${op.method} ${op.path} ${op.tag} ${op.summary} ${op.description}`.toLowerCase();
            const head = `${op.path} ${op.summary} ${op.tag}`.toLowerCase();
            const score = words.length === 0 ? 1 : words.reduce((sum, word) => sum + (head.includes(word) ? 3 : hay.includes(word) ? 1 : 0), 0);
            const all = words.every((word) => hay.includes(word));
            return { op, score: score + (all ? 5 : 0) };
          })
          .filter((row) => row.score > 0)
          .sort((a, b) => b.score - a.score || a.op.path.localeCompare(b.op.path));
        const limit = args.limit ?? 40;
        const lines = scored.slice(0, limit).map(({ op }) => `- ${op.method} ${op.path}  [${op.tag}; ${op.auth}${op.stream ? '; stream' : ''}]  ${op.summary}`);
        return { content: [text(scored.length ? `${scored.length} match(es)${scored.length > limit ? `, first ${limit}` : ''}:\n${lines.join('\n')}` : 'No route this key may call matches. Try other words, or search_api with no arguments for the sections.')] };
      },
    },
    {
      name: 'describe_api',
      title: 'Describe a Moon-Pie route',
      description: 'Everything about one route from search_api: what it does, who may call it, path and query parameters, the JSON request body schema and the answer schema (OpenAPI 3.1). Read-only.',
      inputSchema: schemaOf(DescribeArgs),
      annotations: { title: 'Describe a Moon-Pie route', readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      run: async (raw, caller) => {
        const args = parse(DescribeArgs, raw);
        const { ops, doc } = operations(ctx, caller, generators());
        const wanted = args.path.split('?')[0]?.replace(/\/+$/, '') ?? args.path;
        const normal = (path: string): string => path.replace(/\{[^}]*\}|:[A-Za-z0-9_]+/g, '{}');
        const op = ops.find((candidate) => candidate.method === args.method && (candidate.path === wanted || normal(candidate.path) === normal(wanted)));
        if (!op) throw new ApiError(404, 'not_found', `no route ${args.method} ${args.path} that this key may call; use search_api to find one`);
        // The component schemas it refers to, so the answer stands alone.
        const schemas = ((doc.components as Record<string, unknown> | undefined)?.schemas ?? {}) as Record<string, unknown>;
        const used: Record<string, unknown> = {};
        const queue = [JSON.stringify(op.operation)];
        while (queue.length) {
          const chunk = queue.pop() as string;
          for (const match of chunk.matchAll(/#\/components\/schemas\/([A-Za-z0-9_.-]+)/g)) {
            const name = match[1] as string;
            if (used[name] || !schemas[name]) continue;
            used[name] = schemas[name];
            queue.push(JSON.stringify(schemas[name]));
          }
        }
        const notes = op.stream ? '\nThis route is a server-sent event stream: call_api cannot hold it open. Poll the matching non-stream route instead (for a job: get_job).' : '';
        return { content: [text(`${op.method} ${op.path}${notes}\n${json({ operation: op.operation, schemas: used })}`)] };
      },
    },
  ];
  if (options.callApi) {
    tools.push({
      name: 'call_api',
      title: 'Call a Moon-Pie route',
      description:
        'Call any route this key may call (find it with search_api, read its fields with describe_api), with the same checks as a direct API call. Returns the status and the JSON answer (images and audio inline, other files as a link). For generation, chat and jobs prefer the named tools. Event streams and WebSockets are not supported here. Methods other than GET change things on the server: do only what the user asked for.',
      inputSchema: schemaOf(CallArgs),
      annotations: { title: 'Call a Moon-Pie route', readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      run: async (raw, caller) => {
        const args = parse(CallArgs, raw);
        let url = args.path;
        if (args.query && Object.keys(args.query).length) {
          const query = new URLSearchParams(Object.entries(args.query).map(([key, value]): [string, string] => [key, String(value)]));
          url += `${url.includes('?') ? '&' : '?'}${query.toString()}`;
        }
        const pathname = url.split('?')[0] ?? url;
        if (pathname === MCP_PATH || pathname.startsWith(`${MCP_PATH}/`)) throw new ApiError(400, 'invalid_request', 'call_api cannot call the MCP endpoint itself');
        const def = caller.match(args.method, url);
        if (!def) throw new ApiError(404, 'not_found', `no route ${args.method} ${pathname} on this listener; use search_api to find one`);
        if (!principalMayCall(caller.principal, def)) throw new ApiError(403, 'scope_denied', `this key may not call ${args.method} ${def.path}`);
        if (def.stream) throw new ApiError(400, 'invalid_request', `${args.method} ${def.path} is an event stream, which call_api cannot hold open; poll the non-stream route instead (for a job: get_job)`);
        const answer = await caller.request(args.method, url, args.method === 'GET' ? undefined : args.body);
        const head = `${answer.status} ${args.method} ${pathname}`;
        if (answer.status === 204 || answer.body.length === 0) return { content: [text(`${head}: no body.`)], ...(answer.status >= 400 ? { isError: true } : {}) };
        if (answer.type === 'application/json' || answer.type.endsWith('+json')) {
          const parsed = parseJson(answer.body);
          return { content: [text(`${head}\n${parsed === undefined ? answer.body.toString('utf8') : json(parsed)}`)], ...(answer.status >= 400 ? { isError: true } : {}) };
        }
        if (answer.status >= 400) return { content: [text(`${head}\n${answer.body.toString('utf8').slice(0, 2000)}`)], isError: true };
        return { content: [text(head), ...fileContent(caller, answer, url, pathname.split('/').pop() || 'file')] };
      },
    });
  }
  return tools;
}

/** The generators extension's capabilities for this caller, without importing it (as `GET /v1/openapi.json` does). */
export function generatorsFor(extensions: readonly ServerExtension[], caller: Caller): CapabilityEntry[] {
  for (const extension of extensions) {
    const capabilities = (extension as { capabilities?: { build?: (who: unknown) => { generators: CapabilityEntry[] } } | null }).capabilities;
    if (capabilities?.build) {
      try {
        return capabilities.build(caller.principal).generators;
      } catch {
        return [];
      }
    }
  }
  return [];
}

/** The frontier extension says whether this caller may hand work to a CLI (`frontier.allow`). */
function frontierMayUse(extensions: readonly ServerExtension[], caller: Caller): boolean {
  const extension = extensions.find((candidate) => candidate.name === 'frontier') as (ServerExtension & { service?: { mayUse(principal: unknown): boolean } | null }) | undefined;
  return extension?.service?.mayUse(caller.principal) ?? false;
}

const AskFrontierArgs = z
  .object({
    agent: z.string().min(1).max(120).describe('claude, codex or gemini, or a model id from list_models (claude-code:opus)'),
    task: z.string().min(1).max(200_000).describe('The whole task: the agent sees nothing of your conversation'),
    session: z.string().max(80).optional().describe('Continue an earlier ask_frontier_agent conversation (its `session`)'),
    mode: z.enum(['ask', 'edits', 'plan']).optional().describe('ask (default): the person approves each action in Moon-Pie; edits: file edits go through; plan: read-only'),
  })
  .strict();

function askFrontierTool(): McpTool {
  return {
    name: 'ask_frontier_agent',
    title: 'Ask a frontier agent',
    description:
      'Hand a task to another frontier coding agent running in its own official CLI on the Moon-Pie server (Claude Code, Codex, Antigravity), signed in with the person\'s own subscription. Use it only when the person asks for that agent. Its approvals go to the person in Moon-Pie. Returns its answer and a session id to continue with. Gemini only answers when the person drives it, so it refuses this.',
    inputSchema: schemaOf(AskFrontierArgs),
    annotations: { title: 'Ask a frontier agent', readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    run: async (raw, caller) => {
      const args = parse(AskFrontierArgs, raw);
      const answer = await caller.json<{ session: string; status: string; text: string }>('POST', FRONTIER_ROUTES.run, { agent: args.agent, task: args.task, mode: args.mode ?? 'ask', ...(args.session ? { session: args.session } : {}) });
      return { content: [text(answer.text || '(no answer)'), text(`session: ${answer.session}, status: ${answer.status}`)], isError: answer.status === 'error' };
    },
  };
}

const LocalAgentArgs = z
  .object({
    task: z.string().min(1).max(200_000).describe('The whole task for the local agent'),
    model: z.string().max(200).optional().describe('A local model id from list_models; default: the server\'s default model'),
    project: z.string().max(200).optional().describe('Project id or name to work in (its files); default: a project named "Frontier hand-offs"'),
    session: z.string().max(80).optional().describe('Continue an earlier run_local_agent session (its `session`)'),
    mode: z.enum(['ask', 'auto', 'plan']).optional().describe('ask (default): the person approves risky actions in Moon-Pie; auto: the server\'s own rules decide; plan: read-only'),
    wait_s: z.number().int().min(0).max(1800).optional().describe('How long to wait for the answer, seconds (default 600). 0: start it and return at once'),
  })
  .strict();

const LOCAL_HANDOFF_PROJECT = 'Frontier hand-offs';
const AGENT_DONE = new Set(['idle', 'finished', 'failed', 'interrupted']);

function lastAssistantText(messages: Record<string, unknown>[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role !== 'assistant') continue;
    const content = message.content;
    if (typeof content === 'string' && content.trim()) return content;
    if (Array.isArray(content)) {
      const joined = content.map((part) => (part && typeof part === 'object' && (part as { type?: string }).type === 'text' ? String((part as { text?: unknown }).text ?? '') : '')).join('').trim();
      if (joined) return joined;
    }
  }
  return '';
}

function runLocalAgentTool(): McpTool {
  return {
    name: 'run_local_agent',
    title: 'Run a local agent',
    description:
      'Hand a task to one of Moon-Pie\'s own agents: a full agent (files, shell in its sandbox, web, image/3D/sound/video tools) running on a local model on the owner\'s GPUs, private and with no per-token cost. Use it when the person asks for a local agent, or for long, private or GPU-heavy work. It works in a Moon-Pie project; its approvals go to the person in Moon-Pie. Returns its final answer and a session id to continue with.',
    inputSchema: schemaOf(LocalAgentArgs),
    annotations: { title: 'Run a local agent', readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    run: async (raw, caller) => {
      const args = parse(LocalAgentArgs, raw);
      const mode = args.mode ?? 'ask';
      let sessionId = args.session;
      if (sessionId) {
        await caller.json('POST', `/api/sessions/${encodeURIComponent(sessionId)}/messages`, { text: args.task });
      } else {
        const { projects } = await caller.json<{ projects: { id: string; name: string }[] }>('GET', '/api/projects');
        const wanted = args.project ?? LOCAL_HANDOFF_PROJECT;
        let project = projects.find((p) => p.id === wanted) ?? projects.find((p) => p.name.toLowerCase() === wanted.toLowerCase());
        if (!project) {
          if (args.project) throw new ApiError(404, 'not_found', `no project "${args.project}"`);
          project = await caller.json<{ id: string; name: string }>('POST', '/api/projects', { name: LOCAL_HANDOFF_PROJECT, description: 'Tasks that Claude Code, Codex or Antigravity handed to local agents.' });
        }
        const created = await caller.json<{ id: string }>('POST', `/api/projects/${encodeURIComponent(project.id)}/sessions`, { title: args.task.slice(0, 120), prompt: args.task, permission_mode: mode, ...(args.model ? { model: args.model } : {}) });
        sessionId = created.id;
      }
      const deadline = Date.now() + (args.wait_s ?? 600) * 1000;
      let state = 'queued';
      let error: string | null = null;
      // Give the run a moment to leave `idle` before the first look.
      await new Promise((resolve) => setTimeout(resolve, 300));
      for (;;) {
        const session = await caller.json<{ state: string; error: string | null }>('GET', `/api/sessions/${encodeURIComponent(sessionId)}`);
        state = session.state;
        error = session.error;
        if (AGENT_DONE.has(state) || Date.now() >= deadline || caller.signal.aborted) break;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      if (!AGENT_DONE.has(state)) return { content: [text(`Still working (${state}). Ask again later with session "${sessionId}", or look in Moon-Pie under Agents.`)] };
      const transcript = await caller.json<{ messages: Record<string, unknown>[] }>('GET', `/api/sessions/${encodeURIComponent(sessionId)}/transcript`);
      const answer = lastAssistantText(transcript.messages);
      return { content: [text(answer || error || '(no answer)'), text(`session: ${sessionId}, state: ${state}`)], isError: state === 'failed' };
    },
  };
}

/** Every tool this caller may use on this listener, in the order an agent should meet them. */
export function toolsFor(ctx: AppContext, extensions: readonly ServerExtension[], caller: Caller, options: McpOptions): McpTool[] {
  const may = (method: Method, path: string): boolean => {
    const def = caller.routes.find((candidate) => candidate.method === method && candidate.path === path);
    return def !== undefined && principalMayCall(caller.principal, def);
  };
  let generators: CapabilityEntry[] | null = null;
  const loadGenerators = (): CapabilityEntry[] => (generators ??= generatorsFor(extensions, caller));
  const tools: McpTool[] = [];
  if (may('GET', '/api/auth/whoami')) tools.push(whoamiTool());
  if (may('POST', '/v1/chat/completions')) tools.push(chatTool());
  if (may('GET', '/v1/models')) tools.push(listModelsTool());
  if (may('GET', '/v1/capabilities')) {
    tools.push(listGeneratorsTool());
    for (const entry of loadGenerators()) {
      const route = KIND_CREATE_ROUTES[entry.kind];
      if (!route || !entry.allowed) continue;
      const [method, path] = route.split(' ') as [Method, string];
      if (may(method, path)) tools.push(generatorTool(entry, route));
    }
  }
  if (may('POST', '/api/projects/:id/sessions') && may('GET', '/api/projects') && may('GET', '/api/sessions/:id/transcript')) tools.push(runLocalAgentTool());
  if (may('POST', FRONTIER_ROUTES.run) && frontierMayUse(extensions, caller)) tools.push(askFrontierTool());
  if (may('GET', '/v1/jobs/:id')) tools.push(getJobTool());
  if (may('GET', '/v1/jobs')) tools.push(listJobsTool());
  if (may('GET', '/v1/jobs/:id/result')) tools.push(getJobFileTool());
  if (may('POST', '/v1/jobs/:id/cancel')) tools.push(cancelJobTool());
  tools.push(...apiTools(ctx, loadGenerators, options));
  return tools;
}
