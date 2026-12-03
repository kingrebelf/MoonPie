/**
 * "Connect your tools" snippets, the generator endpoint catalogue and the agent handoff file. Pure functions over
 * data the caller read from the server (base URL, models, the key's limits): nothing here invents a URL.
 * Snippets read the key from `MOONPIE_API_KEY`; the plaintext appears only when the caller passes it on purpose
 * (right after a key was created).
 */

export interface SnippetOptions {
  /** Base URL of the server as the client will reach it, e.g. `https://api.example.com` (a trailing slash is removed). */
  origin: string;
  model: string;
  /** Shown only on the `export MOONPIE_API_KEY=` line. A placeholder unless the person asked for the new key to be inserted. */
  keyPlaceholder?: string;
}

export type SnippetId = 'curl' | 'openai-python' | 'openai-js' | 'anthropic-python' | 'anthropic-js' | 'claude-code' | 'env' | 'generators';

export interface Snippet {
  id: SnippetId;
  title: string;
  /** Highlighter hint. */
  language: 'bash' | 'ts' | 'python' | 'json';
  /** File name shown on the code block. */
  file: string;
  /** One line under the code, when the snippet needs a word of explanation. */
  note?: string;
  code: string;
}

export const KEY_ENV = 'MOONPIE_API_KEY';
export const DEFAULT_KEY_PLACEHOLDER = 'mp_xxxxxxxx_YOUR-KEY';

const trim = (origin: string): string => origin.replace(/\/+$/, '');

/** True for an address only this machine can reach (`127.x`, `localhost`, `::1`). */
export function isLoopbackHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '::1' || h.startsWith('127.') || h.endsWith('.localhost');
}

/** True for a wildcard bind address: the listener answers on every address of the machine. */
export function isWildcardHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '');
  return h === '0.0.0.0' || h === '::' || h === '';
}

export function connectSnippets(opts: SnippetOptions): Snippet[] {
  const origin = trim(opts.origin);
  const model = opts.model;
  const placeholder = opts.keyPlaceholder ?? DEFAULT_KEY_PLACEHOLDER;
  const m = JSON.stringify(model);

  return [
    {
      id: 'curl',
      title: 'curl',
      language: 'bash',
      file: 'terminal',
      code: `export ${KEY_ENV}="${placeholder}"

curl -N "${origin}/v1/chat/completions" \\
  -H "Authorization: Bearer $${KEY_ENV}" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": ${m},
    "stream": true,
    "messages": [{"role": "user", "content": "Hello!"}]
  }'`,
    },
    {
      id: 'openai-python',
      title: 'OpenAI SDK (Python)',
      language: 'python',
      file: 'chat.py',
      code: `import os
from openai import OpenAI

client = OpenAI(
    base_url="${origin}/v1",
    api_key=os.environ["${KEY_ENV}"],
)

stream = client.chat.completions.create(
    model=${m},
    messages=[{"role": "user", "content": "Hello!"}],
    stream=True,
)
for chunk in stream:
    if chunk.choices and chunk.choices[0].delta.content:
        print(chunk.choices[0].delta.content, end="", flush=True)`,
    },
    {
      id: 'openai-js',
      title: 'OpenAI SDK (JavaScript)',
      language: 'ts',
      file: 'chat.mjs',
      code: `import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: '${origin}/v1',
  apiKey: process.env.${KEY_ENV},
});

const stream = await client.chat.completions.create({
  model: ${m},
  messages: [{ role: 'user', content: 'Hello!' }],
  stream: true,
});
for await (const chunk of stream) {
  process.stdout.write(chunk.choices[0]?.delta?.content ?? '');
}`,
    },
    {
      id: 'anthropic-python',
      title: 'Anthropic SDK (Python)',
      language: 'python',
      file: 'messages.py',
      code: `import os
from anthropic import Anthropic

client = Anthropic(
    base_url="${origin}",
    api_key=os.environ["${KEY_ENV}"],
)

message = client.messages.create(
    model=${m},
    max_tokens=1024,
    messages=[{"role": "user", "content": "Hello!"}],
)
print(message.content)
# Errors carry the request id (message._request_id, or e.request_id): quote it when you report a problem.`,
    },
    {
      id: 'anthropic-js',
      title: 'Anthropic SDK (JavaScript)',
      language: 'ts',
      file: 'messages.mjs',
      code: `import Anthropic from '@anthropic-ai/sdk';

const client = new Anthropic({
  baseURL: '${origin}',
  apiKey: process.env.${KEY_ENV},
});

const message = await client.messages.create({
  model: ${m},
  max_tokens: 1024,
  messages: [{ role: 'user', content: 'Hello!' }],
});
console.log(message.content);`,
    },
    {
      id: 'claude-code',
      title: 'Claude Code',
      language: 'bash',
      file: 'terminal',
      note: 'Claude Code speaks the Anthropic dialect: it calls /v1/messages on the base URL and sends the key as a bearer token.',
      code: `export ${KEY_ENV}="${placeholder}"

export ANTHROPIC_BASE_URL="${origin}"
export ANTHROPIC_AUTH_TOKEN="$${KEY_ENV}"
export ANTHROPIC_MODEL=${m}
export ANTHROPIC_SMALL_FAST_MODEL=${m}

claude`,
    },
    {
      id: 'env',
      title: 'Other tools',
      language: 'bash',
      file: '.env',
      note: 'For anything with a "base URL" box (Cursor, Continue, aider, LiteLLM, Open WebUI): the OpenAI base URL ends in /v1, the Anthropic one does not.',
      code: `${KEY_ENV}="${placeholder}"

# OpenAI-compatible tools
OPENAI_BASE_URL="${origin}/v1"
OPENAI_API_KEY="${placeholder}"

# Anthropic-compatible tools
ANTHROPIC_BASE_URL="${origin}"
ANTHROPIC_AUTH_TOKEN="${placeholder}"

# The model name to type into the tool
MOONPIE_MODEL=${m}`,
    },
    {
      id: 'generators',
      title: 'Generators',
      language: 'bash',
      file: 'terminal',
      note: 'Every generator answers 202 with a job. Poll its status_url (or read events_url as SSE), then fetch the result.',
      code: `export ${KEY_ENV}="${placeholder}"
AUTH="Authorization: Bearer $${KEY_ENV}"

# 1. Create an image job (needs the images scope)
JOB=$(curl -s "${origin}/v1/images/generations" -H "$AUTH" -H "Content-Type: application/json" \\
  -d '{"prompt": "a red apple on a wooden table", "width": 1024, "height": 1024}' \\
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')

# 2. Wait until it has finished: queued, loading, running, then succeeded, failed or cancelled
until curl -s "${origin}/v1/jobs/$JOB" -H "$AUTH" | grep -Eq '"state":"(succeeded|failed|cancelled)"'; do sleep 1; done

# 3. Fetch the picture
curl -s "${origin}/v1/jobs/$JOB/result" -H "$AUTH" -o apple.png`,
    },
  ];
}

// ---------------------------------------------------------------- generator endpoints

export interface EndpointInfo {
  id: 'images' | 'cutout' | '3d' | 'sound' | 'video' | 'voice' | 'jobs';
  title: string;
  method: 'GET' | 'POST';
  path: string;
  /** Scope the key needs. `null`: any key, which sees only its own jobs of the kinds its scopes cover. */
  scope: 'images' | '3d' | 'sound' | 'video' | 'voice' | null;
  /** What it does and the main request fields, in one line. */
  summary: string;
  /** Request body of a small working example; null for GET routes. */
  example: Record<string, unknown> | null;
  /** Profile of the legacy studio listener that documents the old routes of this kind, when there is one. */
  studio?: 'studio:images' | 'studio:3d' | 'studio:sound' | 'studio:video';
}

/** The generator and job routes of docs/API.md ("Generators"), with one small example each. */
export const GENERATOR_ENDPOINTS: readonly EndpointInfo[] = [
  {
    id: 'images', title: 'Images', method: 'POST', path: '/v1/images/generations', scope: 'images', studio: 'studio:images',
    summary: 'Text to image, with up to four reference pictures. Fields: prompt, width, height (multiples of 16), seed, steps, variations, reference_images_base64, reference_image_ids, name.',
    example: { prompt: 'a red apple on a wooden table', width: 1024, height: 1024 },
  },
  {
    id: 'cutout', title: 'Background removal', method: 'POST', path: '/v1/images/cutout', scope: 'images', studio: 'studio:images',
    summary: 'Removes the background of a picture and answers with an RGBA PNG job. Send image_base64 (or a data URL, or a multipart file).',
    example: { image_base64: '<base64 of a PNG or JPEG>' },
  },
  {
    id: '3d', title: '3D assets', method: 'POST', path: '/v1/assets', scope: '3d', studio: 'studio:3d',
    summary: 'Picture to textured GLB. Fields: image_base64 or images_base64, engine (trellis2, pixal3d), resolution, seed, variations, name. Result: GET /v1/jobs/{id}/glb.',
    example: { image_base64: '<base64 of a PNG or JPEG>', seed: 1 },
  },
  {
    id: 'sound', title: 'Sound effects', method: 'POST', path: '/v1/sounds', scope: 'sound', studio: 'studio:sound',
    summary: 'Text to sound effect. Fields: prompt, engine (moss, sa3), seconds (0.5 to 30), steps, cfg_scale, seed, negative_prompt, variations, name. Result: GET /v1/jobs/{id}/audio?format=wav|mp3|flac|ogg.',
    example: { prompt: 'metal door slams, short echo', seconds: 3 },
  },
  {
    id: 'video', title: 'Video', method: 'POST', path: '/v1/videos', scope: 'video', studio: 'studio:video',
    summary: 'Text, image, keyframe or reference guided clips of 1 to 5 seconds. Fields: prompt, image, keyframes, references, aspect, resolution (480p, 720p), seconds, quality, seed, name. Result: GET /v1/jobs/{id}/video.',
    example: { prompt: 'a cat walks left to right, side view', seconds: 4, resolution: '480p' },
  },
  {
    id: 'voice', title: 'Speech', method: 'POST', path: '/v1/audio/speech', scope: 'voice',
    summary: 'OpenAI-style text to speech. Fields: input, voice, response_format (mp3, opus, aac, flac, wav, pcm). Answers with the audio itself, not a job.',
    example: { input: 'Hello from Moon-Pie.', voice: 'af_heart', response_format: 'mp3' },
  },
  {
    id: 'jobs', title: 'Jobs', method: 'GET', path: '/v1/jobs', scope: null,
    summary: 'One job surface for every kind: GET /v1/jobs?kind=&state=&limit=, GET /v1/jobs/{id}, GET /v1/jobs/{id}/events (SSE), POST /v1/jobs/{id}/cancel, GET /v1/jobs/{id}/result, DELETE /v1/jobs/{id}.',
    example: null,
  },
];

/** A ready-to-paste curl call for one endpoint. */
export function endpointCurl(e: EndpointInfo, origin: string): string {
  const base = trim(origin);
  const auth = `-H "Authorization: Bearer $${KEY_ENV}"`;
  if (e.example === null) return `curl -s "${base}${e.path}?limit=5" ${auth}`;
  const out = e.id === 'voice' ? ' \\\n  -o hello.mp3' : '';
  return `curl -s "${base}${e.path}" ${auth} \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify(e.example)}'${out}`;
}

// ---------------------------------------------------------------- agent handoff

export interface HandoffModel {
  id: string;
  label: string;
  /** Context tokens per slot. */
  context_length: number;
  aliases: readonly string[];
  vision: boolean;
}

/** The fields of an API key the handoff file describes (a subset of `ApiKey`; limits use 0 for "unlimited"). */
export interface HandoffKey {
  name: string;
  prefix: string;
  scopes: readonly string[];
  /** Model allow-list; empty means every model. */
  models: readonly string[];
  rpm: number;
  tpm: number;
  max_concurrent: number;
  monthly_token_quota: number;
  daily_job_quota: number;
  priority: string;
  ip_allow: readonly string[];
  /** Epoch seconds, or null for no expiry. */
  expires_at: number | null;
}

export interface HandoffOptions {
  /** Base URL the agent should use (the one picked in the UI). */
  origin: string;
  /** True when `origin` only works on the server machine itself. */
  loopback?: boolean;
  /** Language models the key may use, as `GET /v1/models` lists them. */
  models: readonly HandoffModel[];
  /** Id of the server's default model, when known. */
  defaultModel?: string | null;
  /** The key this file is for. Without it the file describes the server only. */
  key?: HandoffKey;
  /** Plaintext of the key. Pass it only right after the key was created and the person asked for it to be included. */
  secret?: string;
  /** Base URLs of the legacy studio listeners (their `/docs` page lists the old per-service routes). */
  studios?: readonly { profile: string; url: string }[];
  /** Epoch milliseconds, for the "written on" line. */
  now?: number;
}

const lim = (v: number, unit: string): string => (v === 0 ? 'unlimited' : `${v.toLocaleString('en-US')} ${unit}`);

/**
 * The Markdown file a coding agent is handed so it can use this server: base URL, how to authenticate, the models
 * with their context sizes, the endpoints the key's scopes allow, the key's limits and worked examples.
 */
export function handoffMarkdown(opts: HandoffOptions): string {
  const origin = trim(opts.origin);
  const F = '```';
  const key = opts.key;
  const has = (scope: string): boolean => !key || key.scopes.includes('admin') || key.scopes.includes(scope);
  const allowed = key && key.models.length > 0 ? opts.models.filter((m) => key.models.includes(m.id) || m.aliases.some((a) => key.models.includes(a))) : opts.models;
  const model = allowed.find((m) => m.id === opts.defaultModel)?.id ?? allowed[0]?.id ?? opts.defaultModel ?? '<model id from GET /v1/models>';
  const out: string[] = [];
  const add = (...lines: string[]): void => { out.push(...lines); };

  add('# Moon-Pie API: agent handoff', '');
  add(`This file tells a coding agent how to use the Moon-Pie server at \`${origin}\`.${opts.now !== undefined ? ` Written ${new Date(opts.now).toISOString().slice(0, 10)}.` : ''}`, '');
  if (opts.loopback) add('> This base URL is a loopback address: it works only on the server machine itself. From another machine use the', '> server\'s network address or public hostname instead.', '');

  add('## Connect', '');
  add(`- Base URL: \`${origin}\``);
  add(`- OpenAI-compatible base URL: \`${origin}/v1\``);
  add(`- Anthropic-compatible base URL: \`${origin}\` (the SDK adds \`/v1/messages\`)`);
  add('- Send the key as `Authorization: Bearer <key>` (or `x-api-key: <key>`). `GET /health` needs no key.');
  if (opts.secret) {
    add('- The key is in this file. Treat the file as a secret: do not commit it, paste it into a chat or leave it in a shared folder.', '');
    add(`${F}bash`, `export MOONPIE_URL="${origin}"`, `export ${KEY_ENV}="${opts.secret}"`, F, '');
  } else {
    add(`- This file holds no key. Read it from the environment variable \`${KEY_ENV}\`; ask the person who gave you this file for one.`, '');
    add(`${F}bash`, `export MOONPIE_URL="${origin}"`, `# ${KEY_ENV} must already be set in your environment.`, F, '');
  }
  add('Check the connection:', '', `${F}bash`, `curl "$MOONPIE_URL/v1/models" -H "Authorization: Bearer $${KEY_ENV}"`, F, '');

  if (key) {
    add('## This key', '');
    add(`- Name: ${key.name} (\`${key.prefix}…\`)`);
    add(`- Scopes: ${key.scopes.map((s) => `\`${s}\``).join(', ')}`);
    add(`- Models: ${key.models.length === 0 ? 'every model' : key.models.map((m) => `\`${m}\``).join(', ')}`);
    add(`- Priority class: \`${key.priority}\` (a request may lower it with \`X-MoonPie-Priority\`, never raise it)`);
    add(`- Requests per minute: ${lim(key.rpm, 'requests')}`);
    add(`- Tokens per minute: ${lim(key.tpm, 'tokens')}`);
    add(`- Running at the same time: ${lim(key.max_concurrent, 'requests')} (more than that wait in the queue; they are not refused)`);
    add(`- Tokens per calendar month (UTC): ${lim(key.monthly_token_quota, 'tokens')}`);
    add(`- Generator jobs per day (UTC): ${lim(key.daily_job_quota, 'jobs')}`);
    add(`- Allowed addresses: ${key.ip_allow.length === 0 ? 'any' : key.ip_allow.map((c) => `\`${c}\``).join(', ')}`);
    add(`- Expires: ${key.expires_at === null ? 'never' : `${new Date(key.expires_at * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`}`, '');
  }

  add('## When a request is refused', '');
  add('- 401: the key is unknown, disabled or expired.');
  add('- 403: the key lacks the scope (`scope_denied`), the model is not on its allow-list (`model_denied`) or the address is not allowed (`ip_denied`).');
  add('- 429 `rate_limited` or `quota_exceeded`: wait the number of seconds in the `Retry-After` header, then try again.');
  add('- 503 `queue_full`, `queue_timeout` or `model_unavailable`: the server is busy or the model is loading. Back off and retry.');
  add('- Errors are JSON: `{"error": {"message", "type", "code"}}` on OpenAI routes, `{"type": "error", "error": {...}}` on `/v1/messages`.');
  add('- Every response carries `X-MoonPie-Request-Id`. Quote it when you report a problem.', '');

  if (has('llm')) {
    add('## Language models', '');
    if (allowed.length === 0) add('The model list was not available when this file was written. Ask the server: `GET /v1/models`.', '');
    else {
      add('| Model id | Name | Context (tokens) | Images | Other names |', '|---|---|---|---|---|');
      for (const m of allowed) add(`| \`${m.id}\` | ${m.label || m.id} | ${m.context_length.toLocaleString('en-US')} | ${m.vision ? 'yes' : 'no'} | ${m.aliases.length ? m.aliases.map((a) => `\`${a}\``).join(', ') : ''} |`);
      add('');
    }
    add('- `POST /v1/chat/completions` (OpenAI chat; streaming SSE, tools), `POST /v1/completions`, `POST /v1/responses`, `POST /v1/embeddings`.');
    add('- `POST /v1/messages` and `POST /v1/messages/count_tokens` (Anthropic).');
    add('- `GET /v1/models` lists the models this key may use.');
    add('- Thinking: the models think before they answer and stream it as `reasoning_content`. Send `"reasoning_effort": "none"` to turn thinking off.');
    add('- While a streamed request waits for a slot the server sends SSE comments (`: queue <position>`). SSE clients ignore them.');
    add('- Closing the connection cancels the request and frees its slot.', '');
    add(`${F}python`, 'import os', 'from openai import OpenAI', '', `client = OpenAI(base_url="${origin}/v1", api_key=os.environ["${KEY_ENV}"])`, 'reply = client.chat.completions.create(', `    model="${model}",`, '    messages=[{"role": "user", "content": "Hello"}],', ')', 'print(reply.choices[0].message.content)', F, '');
    add(`${F}bash`, '# Claude Code and other Anthropic-compatible tools', `export ANTHROPIC_BASE_URL="${origin}"`, `export ANTHROPIC_AUTH_TOKEN="$${KEY_ENV}"`, `export ANTHROPIC_MODEL="${model}"`, F, '');
  }
  if (has('decisions')) add('## Decisions', '', '- `POST /v1/decide` (and `/v1/systemone`): fast structured answers to yes/no and pick-one questions about a state you send.', '');

  const gens = GENERATOR_ENDPOINTS.filter((e) => e.scope !== null && has(e.scope));
  if (gens.length > 0) {
    add('## Generators', '');
    add('Each create call answers `202` with a job: `{"id", "state", "status_url", "events_url", ...}`. Poll `GET /v1/jobs/{id}` (once a second is fine) or read `GET /v1/jobs/{id}/events` as SSE, then fetch `GET /v1/jobs/{id}/result`.', '');
    add('States: `queued`, `loading`, `running`, then `succeeded`, `failed` or `cancelled`. Job ids are prefixed by kind: `img_`, `a3d_`, `snd_`, `vid_`, `tts_`.', '');
    for (const e of gens) {
      add(`### ${e.title}`, '', `\`${e.method} ${e.path}\` (scope \`${e.scope ?? ''}\`). ${e.summary}`, '', `${F}bash`, endpointCurl(e, '$MOONPIE_URL'), F, '');
    }
    add('### Jobs', '');
    add('- `GET /v1/jobs?kind=&state=&limit=` lists your jobs. `GET /v1/jobs/{id}` is one job.');
    add('- `POST /v1/jobs/{id}/cancel` stops a job. `DELETE /v1/jobs/{id}` removes it and its files.');
    add('- `GET /v1/jobs/{id}/result` is the main output; `GET /v1/jobs/{id}/files/{name}` any output by name. A job that has not finished answers 409.');
    add('- Video takes minutes: submit, then poll. Do not hold one connection open for it.', '');
    add(`${F}python`, 'import os, time, requests', '', `BASE = "${origin}"`, `HEAD = {"Authorization": f"Bearer {os.environ['${KEY_ENV}']}"}`, '',
      'job = requests.post(f"{BASE}/v1/images/generations", headers=HEAD,', '                    json={"prompt": "a lighthouse at dusk", "width": 1024, "height": 1024}).json()',
      'while job["state"] not in ("succeeded", "failed", "cancelled"):', '    time.sleep(1)', '    job = requests.get(f"{BASE}/v1/jobs/{job[\'id\']}", headers=HEAD).json()',
      'if job["state"] == "succeeded":', '    open("out.png", "wb").write(requests.get(f"{BASE}/v1/jobs/{job[\'id\']}/result", headers=HEAD).content)', F, '');
  }
  if (key && has('monitor:read')) {
    add('## Monitor', '');
    add('This key may read telemetry: `GET /api/monitor/snapshot` (everything the monitor shows, as JSON), `GET /api/monitor/usage?range=24h&group=key`, and `GET /metrics` (Prometheus text).');
    add('These routes, `/metrics` included, are served on the main (`full`) listener only. The public API address answers `/v1/*`, `/health` and `/api/auth/whoami` and nothing else, so point a scraper at the main address, not at the public hostname.', '');
  }
  if (opts.studios && opts.studios.length > 0) {
    add('## Legacy studio listeners', '');
    add('The routes of the old per-service APIs are still served, each on its own listener. Each has a `/docs` page that lists them:', '');
    for (const s of opts.studios) add(`- \`${s.profile}\`: ${trim(s.url)}/docs`);
    add('');
  }
  add('## More', '');
  add(`The full reference (every route, field and error) is in the server's web UI under API docs, and in \`docs/API.md\` of the Moon-Pie source.`);
  return `${out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}
