/**
 * `GET /v1/openapi.json` in the mock server: a small document in the shape the real server builds
 * (apps/server/src/http/openapi.ts), enough for the API explorer page to be designed and tested without a server.
 */
import { json } from './router';
import type { Router } from './router';
import { MOCK_GENERATORS } from './routes-capabilities';

type Auth = { kind: 'public' } | { kind: 'session' } | { kind: 'authenticated' } | { kind: 'scope'; scopes: string[] };
interface Row { method: string; path: string; tag: string; summary: string; auth: Auth; body?: string; stream?: boolean; generation?: boolean; query?: string[]; dialect?: string; status?: number }

const scope = (...scopes: string[]): Auth => ({ kind: 'scope', scopes });

const ROWS: Row[] = [
  { method: 'GET', path: '/health', tag: 'Health', summary: 'No auth. Legacy shape', auth: { kind: 'public' } },
  { method: 'GET', path: '/v1/openapi.json', tag: 'Health', summary: 'This document', auth: { kind: 'authenticated' }, query: ['only'] },
  { method: 'GET', path: '/v1/models', tag: 'LLM', summary: 'The enabled models with aliases, context length and capabilities', auth: scope('llm'), dialect: 'openai' },
  { method: 'GET', path: '/v1/models/{id}', tag: 'LLM', summary: 'One model; an alias resolves', auth: scope('llm'), dialect: 'openai' },
  { method: 'POST', path: '/v1/chat/completions', tag: 'LLM', summary: 'OpenAI chat. Streaming (SSE), tools, vision when the model has an mmproj', auth: scope('llm'), body: 'ChatRequest', generation: true, dialect: 'openai' },
  { method: 'POST', path: '/v1/messages', tag: 'LLM', summary: 'Anthropic Messages', auth: scope('llm'), generation: true, dialect: 'anthropic' },
  { method: 'GET', path: '/v1/capabilities', tag: 'Generators', summary: 'The generators this server has installed', auth: scope('images', '3d', 'sound', 'video', 'voice', 'avatar') },
  { method: 'POST', path: '/v1/images/generations', tag: 'Generators', summary: 'Image (FLUX.2 Klein 4B)', auth: scope('images'), body: 'ImageJobRequest', generation: true, status: 202 },
  { method: 'GET', path: '/v1/jobs', tag: 'Generators', summary: 'Jobs: owner=me (default for a session) or all (owner and admins)', auth: scope('images', '3d', 'sound', 'video'), query: ['kind', 'state', 'q', 'favorites', 'owner', 'limit', 'offset'] },
  { method: 'GET', path: '/v1/jobs/{id}', tag: 'Generators', summary: 'The job. A waiting job also shows queue_position and waiting_reason', auth: scope('images', '3d', 'sound', 'video') },
  { method: 'PATCH', path: '/v1/jobs/{id}', tag: 'Generators', summary: '{"name"?, "favorite"?}, for every kind', auth: scope('images', '3d', 'sound', 'video') },
  { method: 'DELETE', path: '/v1/jobs/{id}', tag: 'Generators', summary: 'Deletes the job and its files', auth: scope('images', '3d', 'sound', 'video') },
  { method: 'GET', path: '/v1/jobs/{id}/events', tag: 'Generators', summary: 'SSE: state, progress, done', auth: scope('images', '3d', 'sound', 'video'), stream: true },
  { method: 'GET', path: '/v1/jobs/{id}/thumb', tag: 'Generators', summary: 'A small picture of the result, for every kind', auth: scope('images', '3d', 'sound', 'video') },
  { method: 'POST', path: '/v1/music', tag: 'Music', summary: 'Songs or instrumentals', auth: scope('sound'), generation: true, status: 202 },
  { method: 'POST', path: '/v1/audio/speech', tag: 'Voice', summary: 'OpenAI speech', auth: scope('voice'), generation: true, dialect: 'openai' },
  { method: 'GET', path: '/api/auth/me', tag: 'Auth', summary: 'The same {user, csrf, expires_at, account}', auth: { kind: 'session' } },
  { method: 'GET', path: '/api/auth/whoami', tag: 'Auth', summary: 'Who the presented credential is and what it may do', auth: { kind: 'authenticated' } },
  { method: 'GET', path: '/api/keys', tag: 'Keys', summary: 'Keys you may see', auth: scope('keys:manage') },
  { method: 'POST', path: '/api/keys', tag: 'Keys', summary: 'Create a key; the secret is shown once', auth: scope('keys:manage'), body: 'ApiKeyCreate', status: 201 },
  { method: 'DELETE', path: '/api/keys/{id}', tag: 'Keys', summary: 'Delete a key', auth: scope('keys:manage') },
  { method: 'GET', path: '/api/pool', tag: 'Pool', summary: 'Snapshot: gpus, replicas, queues', auth: scope('monitor:read') },
  { method: 'GET', path: '/api/hardware', tag: 'Pool', summary: 'The GPUs found, what each runs, and the models switched off for them', auth: scope('monitor:read') },
  { method: 'POST', path: '/api/hardware/rescan', tag: 'Pool', summary: 'Read the GPUs again; switch models off or back on', auth: scope('admin') },
  { method: 'POST', path: '/api/hardware/models/{id}/force', tag: 'Pool', summary: 'Enable a switched-off model anyway, or undo that', auth: scope('admin') },
  { method: 'GET', path: '/api/pool/events', tag: 'Pool', summary: 'SSE: snapshot, then switch, replica, decisions', auth: scope('monitor:read'), stream: true },
  { method: 'GET', path: '/api/oven', tag: 'Pool', summary: 'Oven Window: one oven per GPU, the viewer\'s jobs by name', auth: scope('monitor:read') },
  { method: 'GET', path: '/api/oven/events', tag: 'Pool', summary: 'SSE: the Oven Window view, again after every change', auth: scope('monitor:read'), stream: true },
  { method: 'GET', path: '/api/monitor/snapshot', tag: 'Monitor', summary: 'Everything current', auth: scope('monitor:read') },
  { method: 'GET', path: '/api/projects', tag: 'Agents', summary: 'Your projects', auth: scope('projects') },
  { method: 'GET', path: '/api/schedules', tag: 'Schedules', summary: 'Your scheduled tasks', auth: scope('agents') },
  { method: 'GET', path: '/api/settings', tag: 'System', summary: 'The whole settings document', auth: scope('admin') },
];

const TAGS: Record<string, string> = {
  Health: 'Is the server up, and this document.',
  LLM: 'Chat, completions, embeddings and the language models (OpenAI and Anthropic shapes).',
  Generators: 'Images, 3D, sound and video: create jobs, follow them, fetch the results.',
  Music: 'Songs and instrumentals.',
  Voice: 'Text to speech and the voice library.',
  Auth: 'Sign-in, two-factor, recovery and your own account.',
  Keys: 'API keys and their usage.',
  Pool: 'The GPU pool: what is loaded where.',
  Monitor: 'Live numbers, history, usage and the request log.',
  Agents: 'Projects, agent sessions, fleets and workspaces.',
  Schedules: 'Agent tasks that run on a timetable.',
  System: 'Settings, services, the tunnel, backups and downloads.',
};

const opId = (method: string, path: string): string =>
  method.toLowerCase() + path.split('/').filter(Boolean).flatMap((s) => (s.startsWith('{') ? ['by', s.slice(1, -1)] : s.split(/[^A-Za-z0-9]+/))).filter(Boolean).map((w) => w[0]?.toUpperCase() + w.slice(1)).join('');

export function mockOpenApi(): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const row of ROWS) {
    const params = [...row.path.matchAll(/\{([^}]+)\}/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: { type: 'string' } }));
    for (const name of row.query ?? []) params.push({ name, in: 'query', required: false, schema: { type: 'string' } });
    const status = String(row.status ?? 200);
    const error = { $ref: `#/components/responses/${row.dialect === 'openai' ? 'OpenAIError' : row.dialect === 'anthropic' ? 'AnthropicError' : 'MoonPieError'}` };
    (paths[row.path] ??= {})[row.method.toLowerCase()] = {
      operationId: opId(row.method, row.path),
      summary: row.summary,
      description: row.auth.kind === 'scope' ? `Needs ${row.auth.scopes.length > 1 ? 'one of the scopes' : 'the scope'} ${row.auth.scopes.join(', ')}.` : 'Any valid API key or session.',
      tags: [row.tag],
      security: row.auth.kind === 'public' ? [] : [{ bearer: [] }, { session: [] }],
      ...(params.length ? { parameters: params } : {}),
      ...(row.body ? { requestBody: { required: true, content: { 'application/json': { schema: { $ref: `#/components/schemas/${row.body}` } } } } } : {}),
      responses: { [status]: { description: 'Success.', ...(row.stream ? { content: { 'text/event-stream': { schema: { type: 'string' } } } } : {}) }, ...(row.auth.kind !== 'public' ? { 401: error, 403: error } : {}), default: error },
      'x-moonpie-auth': row.auth,
      ...(row.stream ? { 'x-moonpie-stream': true } : {}),
      ...(row.generation ? { 'x-moonpie-generation': true } : {}),
      ...(row.dialect ? { 'x-moonpie-dialect': row.dialect } : {}),
      ...(row.body === 'ImageJobRequest' ? { 'x-moonpie-generator': { kind: 'image', title: 'FLUX.2 Klein 4B', model: 'flux2-klein-4b', state: 'ready', licence: 'Apache-2.0' } } : {}),
    };
  }
  const image = MOCK_GENERATORS.find((g) => g.kind === 'image');
  const errorSchema = { type: 'object', properties: { error: { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' } }, required: ['code', 'message'] } }, required: ['error'] };
  return {
    openapi: '3.1.0',
    info: { title: 'Moon-Pie API', version: '0.1.0-mock', description: 'Mock document.' },
    servers: [{ url: '/' }],
    tags: Object.entries(TAGS).map(([name, description]) => ({ name, description })),
    paths,
    components: {
      schemas: {
        ImageJobRequest: { title: 'FLUX.2 Klein 4B request', ...(image?.job_schema ?? {}) },
        ChatRequest: { type: 'object', required: ['model', 'messages'], properties: { model: { type: 'string', description: 'A model id or alias' }, messages: { type: 'array', items: { type: 'object', required: ['role', 'content'], properties: { role: { type: 'string', enum: ['system', 'user', 'assistant'] }, content: { type: 'string' } } } }, stream: { type: 'boolean', default: false }, max_tokens: { type: 'integer', minimum: 1 } } },
        ApiKeyCreate: { type: 'object', required: ['name', 'scopes'], properties: { name: { type: 'string', minLength: 1, maxLength: 64 }, scopes: { type: 'array', items: { type: 'string', enum: ['llm', 'images', '3d', 'sound', 'video', 'voice', 'avatar', 'agents', 'monitor:read', 'admin'] } }, rpm: { type: 'integer', minimum: 0, default: 0 }, priority: { type: 'string', enum: ['low', 'standard', 'high'], default: 'standard' }, note: { type: 'string', maxLength: 1000, default: '' } } },
        MoonPieError: errorSchema,
        OpenAIError: errorSchema,
        AnthropicError: { type: 'object', properties: { type: { const: 'error' }, error: { type: 'object', properties: { type: { type: 'string' }, message: { type: 'string' } } } } },
      },
      responses: {
        MoonPieError: { description: 'An error.', content: { 'application/json': { schema: { $ref: '#/components/schemas/MoonPieError' } } } },
        OpenAIError: { description: 'An error.', content: { 'application/json': { schema: { $ref: '#/components/schemas/OpenAIError' } } } },
        AnthropicError: { description: 'An error.', content: { 'application/json': { schema: { $ref: '#/components/schemas/AnthropicError' } } } },
      },
    },
    'x-moonpie-profile': 'full',
  };
}

export function registerOpenApi(router: Router): void {
  router.get('/v1/openapi.json', () => json(mockOpenApi()));
}
