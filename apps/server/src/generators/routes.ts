import type { Scope } from '@moonpie/shared';
import type { Principal } from '../auth/principal.js';
import { API_PROFILES, type ProfileSelector, type RouteContext, type RouteDef } from '../http/registry.js';
import { isRecord } from '../util/misc.js';
import { ApiError } from '../http/errors.js';
import { STUDIO_KINDS, STUDIO_SCOPE, type Api, type Studio } from './api.js';
import { transcribe } from './transcriptions.js';
import { rerunJob } from './rerun.js';
import { bodyObject } from './uploads.js';
import { musicStems } from './stems.js';

const MIB = 1024 * 1024;
/** Uploads travel as base64 inside JSON (4 x 16 MiB reference images) or as multipart. */
const UPLOAD_LIMIT = 128 * MIB;
const ALL: Scope[] = ['images', '3d', 'sound', 'video', 'avatar', 'voice', 'render', 'training'];

type Handler = (rc: RouteContext, principal: Principal) => unknown | Promise<unknown>;

export interface DocRoute {
  method: RouteDef['method'];
  path: string;
  /** False for the routes the legacy services left open (`/health`, `/docs`). */
  auth: boolean;
  summary: string;
}

/** Paths in Fastify syntax (`:id`) as the legacy docs wrote them (`{job_id}`). */
const docPath = (path: string): string => path.replace(/:([A-Za-z]+)/g, (_match, name: string) => `{${name === 'id' ? 'job_id' : name}}`);

/** A multipart or JSON body as one object (uploads arrive as Buffers and are decoded like base64 fields). */
function normalizeBody(rc: RouteContext): void {
  const type = rc.req.headers['content-type'];
  if (Buffer.isBuffer(rc.req.body) && /^multipart\/form-data/i.test(type ?? '')) (rc.req as { body: unknown }).body = bodyObject(rc.req.body, type);
}

/**
 * Unified routes (ARCHITECTURE section 9) for the `full` and `public-api` listeners. Errors are Moon-Pie shaped.
 */
export function unifiedRoutes(api: Api, only: Studio | null = null, profiles: readonly ProfileSelector[] = API_PROFILES, prefix = ''): RouteDef[] {
  const routes: RouteDef[] = [];
  // `only`: the copy of this surface that one studio page uses. Every route there needs that studio's scope, and the
  // shared job routes list and serve that studio's kinds, nothing else the key could see on the main API.
  const kinds = only ? STUDIO_KINDS[only] : undefined;
  const add = (method: RouteDef['method'], path: string, scopes: Scope[], handler: Handler, options: { bodyLimit?: number; generation?: boolean; stream?: boolean; dialect?: RouteDef['dialect'] } = {}): void => {
    routes.push({
      method,
      path: `${prefix}${path}`,
      profiles,
      // The registry authenticates (before the body is read). The shared job surface serves several scopes (a key
      // with only `images` may read `/v1/jobs` for its images): any one of them opens the route, and the handler
      // narrows to the kinds the credential's scopes cover.
      auth: only ? { scope: STUDIO_SCOPE[only] } : scopes.length === 1 ? { scope: scopes[0] as Scope } : { anyScope: scopes },
      dialect: options.dialect ?? 'moonpie',
      bodyLimit: options.bodyLimit,
      generation: options.generation,
      stream: options.stream,
      handler: (rc) => {
        normalizeBody(rc);
        return handler(rc, rc.principal as Principal);
      },
    });
  };
  const body = (rc: RouteContext): Record<string, unknown> => (isRecord(rc.req.body) ? rc.req.body : {});
  const create = { bodyLimit: UPLOAD_LIMIT, generation: true };

  // Create
  add('POST', '/v1/images/generations', ['images'], (rc, who) => api.created(rc, null, api.gen.images(api.caller(rc, who), body(rc))), create);
  add('POST', '/v1/images/cutout', ['images'], (rc, who) => {
    const input = body(rc);
    const source = typeof input.image_id === 'string' ? { record: api.job(who, input.image_id, ['image', 'cutout'], 'Unknown image id') } : { image: input.image ?? input.image_base64 ?? input.file };
    return api.created(rc, null, [api.gen.cutout(api.caller(rc, who), source, { name: typeof input.name === 'string' ? input.name.slice(0, 80) : null })]);
  }, create);
  add('POST', '/v1/images/upscale', ['images'], (rc, who) => {
    const input = body(rc);
    const upload = input.image ?? input.image_base64;
    if (typeof input.image_id !== 'string' && upload === undefined) throw new ApiError(422, 'invalid_request', 'image_id (a library image) or image (an uploaded picture) is required');
    const source = typeof input.image_id === 'string' ? api.job(who, input.image_id, ['image', 'cutout'], 'Unknown image id') : { image: upload };
    return api.created(rc, null, [api.gen.upscale(api.caller(rc, who), source, input)]);
  }, create);
  add('POST', '/v1/assets', ['3d'], (rc, who) => api.assetsCreate(rc, who, null), create);
  add('POST', '/v1/sounds', ['sound'], (rc, who) => api.created(rc, null, api.gen.sounds(api.caller(rc, who), body(rc))), { generation: true });
  add('POST', '/v1/music', ['sound'], (rc, who) => api.created(rc, null, api.music(rc, who)), create);
  add('POST', '/v1/music/voice', ['sound'], (rc, who) => api.created(rc, null, api.musicVoice(rc, who)), create);
  add('POST', '/v1/music/stems', ['sound'], (rc, who) => api.created(rc, null, musicStems(api, rc, who)), create);
  add('POST', '/v1/music/edit', ['sound'], (rc, who) => api.created(rc, null, api.musicEdit(rc, who)), create);
  // The stem mixer of a song (music-mix.ts): settings kept with the song, "Save mix" renders a new take on the server.
  add('GET', '/v1/music/:id/mix', ['sound'], (rc, who) => api.mixer.view(rc, who));
  add('PUT', '/v1/music/:id/mix', ['sound'], (rc, who) => api.mixer.save(rc, who));
  add('DELETE', '/v1/music/:id/mix', ['sound'], (rc, who) => api.mixer.reset(rc, who));
  add('POST', '/v1/music/:id/mix/render', ['sound'], (rc, who) => api.created(rc, null, [api.mixer.render(rc, who)]), { generation: true });
  add('POST', '/v1/music/lyrics', ['sound'], (rc, who) => api.musicLyrics(rc, who), { generation: true });
  add('POST', '/v1/videos', ['video'], (rc, who) => api.created(rc, null, api.gen.videos(api.caller(rc, who), body(rc))), create);
  add('POST', '/v1/audio/speech', ['voice'], (rc, who) => api.speech(rc, who), { generation: true, dialect: 'openai' });
  // Speech to text (OpenAI shape) on the voice worker's faster-whisper; the recording is not kept.
  add('POST', '/v1/audio/transcriptions', ['voice'], (rc, who) => transcribe(api, rc, who), { bodyLimit: 40 * MIB, generation: true, dialect: 'openai' });
  add('GET', '/v1/audio/voices', ['voice'], (rc, who) => api.speechVoices(rc, who), { dialect: 'openai' });

  // The shared job surface
  add('GET', '/v1/jobs', ALL, (rc, who) => api.list(rc, who, null, kinds));
  add('GET', '/v1/jobs/:id', ALL, (rc, who) => api.view(api.job(who, (rc.req.params as { id: string }).id, kinds)));
  add('PATCH', '/v1/jobs/:id', ALL, (rc, who) => api.patch(rc, who, null, kinds));
  add('GET', '/v1/jobs/:id/events', ALL, (rc, who) => api.events(rc, who, kinds), { stream: true });
  add('POST', '/v1/jobs/:id/cancel', ALL, (rc, who) => api.cancel(rc, who, null, kinds));
  // The same job again with its stored inputs (generators/rerun.ts).
  add('POST', '/v1/jobs/:id/rerun', ALL, (rc, who) => rerunJob(api, rc, who, kinds), { generation: true });
  add('DELETE', '/v1/jobs/:id', ALL, (rc, who) => api.remove(rc, who, kinds));
  add('GET', '/v1/jobs/:id/result', ALL, (rc, who) => api.result(rc, who, kinds));
  add('GET', '/v1/jobs/:id/files/*', ALL, (rc, who) => api.namedFile(rc, who, kinds));
  // The thumbnail of any kind that has one (`has_thumb`): image, 3D render, video poster, sound waveform.
  add('GET', '/v1/jobs/:id/thumb', ALL, (rc, who) => api.thumb(rc, who, kinds));

  // Images
  add('GET', '/v1/images', ['images'], (rc, who) => api.imageLibrary(rc, who, null));
  add('DELETE', '/v1/images', ['images'], (rc, who) => api.imagesDelete(rc, who));
  add('PATCH', '/v1/images/:id', ['images'], (rc, who) => api.patch(rc, who, null, ['image', 'cutout']));
  add('DELETE', '/v1/images/:id', ['images'], (rc, who) => api.imageDelete(rc, who));
  add('GET', '/v1/images/:id/thumb', ['images'], (rc, who) => api.imageThumb(rc, who));
  add('GET', '/v1/images/:id/file', ['images'], (rc, who) => api.imageFileRoute(rc, who));
  add('POST', '/v1/images/:id/cutout', ['images'], (rc, who) => api.imageCutout(rc, who, null), { generation: true });
  add('POST', '/v1/images/:id/derive', ['images'], (rc, who) => api.imageDerive(rc, who, null));
  add('POST', '/v1/images/:id/ascii', ['images'], (rc, who) => api.imageAscii(rc, who, null));
  add('POST', '/v1/images/:id/to-3d', ['images'], (rc, who) => api.imageTo3d(rc, who, null), { generation: true });

  // 3D
  add('GET', '/v1/engines', ['3d'], () => api.engines());
  add('GET', '/v1/jobs/:id/glb', ['3d'], (rc, who) => api.assetGlb(rc, who));
  add('GET', '/v1/jobs/:id/geometry', ['3d'], (rc, who) => api.assetGeometry(rc, who));
  add('POST', '/v1/jobs/:id/preview', ['3d'], (rc, who) => api.assetPreview(rc, who));
  add('POST', '/v1/jobs/:id/export/:fmt', ['3d'], (rc, who) => api.assetExport(rc, who));
  add('GET', '/v1/exports/:id', ['3d'], (rc, who) => api.exportStatus(rc, who));
  add('GET', '/v1/exports/:id/download', ['3d'], (rc, who) => api.exportDownload(rc, who));
  add('POST', '/v1/jobs/:id/segment', ['3d'], (rc, who) => api.assetSegment(rc, who));
  add('GET', '/v1/jobs/:id/parts', ['3d'], (rc, who) => api.assetParts(rc, who));
  add('DELETE', '/v1/jobs/:id/parts', ['3d'], (rc, who) => api.assetPartsDelete(rc, who));
  add('PUT', '/v1/jobs/:id/thumb', ['3d'], (rc, who) => api.assetThumbPut(rc, who), { bodyLimit: MIB });
  add('GET', '/v1/jobs/:id/input/:index', ['3d'], (rc, who) => api.assetInput(rc, who));

  // Sound
  add('GET', '/v1/jobs/:id/audio', ['sound'], (rc, who) => api.soundAudio(rc, who));
  add('POST', '/v1/jobs/:id/clip', ['sound'], (rc, who) => api.soundClip(rc, who, null));
  add('GET', '/v1/jobs/:id/peaks', ['sound'], (rc, who) => api.soundPeaks(rc, who));

  // Video
  add('GET', '/v1/jobs/:id/video', ['video'], (rc, who) => api.videoFile(rc, who));
  add('GET', '/v1/jobs/:id/poster', ['video'], (rc, who) => api.videoPoster(rc, who));
  add('GET', '/v1/jobs/:id/last-frame', ['video'], (rc, who) => api.videoLastFrame(rc, who));
  add('GET', '/v1/jobs/:id/inputs/:name', ['video'], (rc, who) => api.videoInput(rc, who));
  return routes;
}

interface LegacyEntry extends DocRoute {
  handler: Handler | ((rc: RouteContext) => unknown);
  bodyLimit?: number;
  generation?: boolean;
  stream?: boolean;
}

/** The routes of one legacy service, exactly as the legacy studios served them (paths, fields, shapes; test/generators/CONFORMANCE.md). */
function legacyTable(api: Api, studio: Studio): LegacyEntry[] {
  const kinds = STUDIO_KINDS[studio];
  const body = (rc: RouteContext): Record<string, unknown> => (isRecord(rc.req.body) ? rc.req.body : {});
  const id = (rc: RouteContext): string => (rc.req.params as { id: string }).id;
  const table: LegacyEntry[] = [
    { method: 'GET', path: '/health', auth: false, summary: 'Service health', handler: () => api.health(studio) },
    { method: 'GET', path: '/v1/models', auth: true, summary: 'Models of this service', handler: () => api.models(studio) },
    { method: 'GET', path: '/v1/jobs/:id', auth: true, summary: 'Job status', handler: (rc: RouteContext, who: Principal) => api.legacy(api.job(who, id(rc), kinds)) },
    { method: 'POST', path: '/v1/jobs/:id/cancel', auth: true, summary: 'Cancel a queued or running job', handler: (rc: RouteContext, who: Principal) => api.cancel(rc, who, studio, kinds) },
    { method: 'GET', path: '/v1/jobs/:id/events', auth: true, summary: 'Progress as server-sent events', stream: true, handler: (rc: RouteContext, who: Principal) => api.events(rc, who, kinds) },
  ];
  const add = (method: RouteDef['method'], path: string, summary: string, handler: Handler, extra: Partial<LegacyEntry> = {}): void => void table.push({ method, path, auth: true, summary, handler, ...extra });
  const create = { bodyLimit: UPLOAD_LIMIT, generation: true };

  if (studio === 'images') {
    add('POST', '/v1/images/generations', 'Generate 1 to 4 images', (rc, who) => api.created(rc, studio, api.gen.images(api.caller(rc, who), body(rc))), create);
    add('GET', '/v1/jobs/:id/result', 'The PNG of a finished job', (rc, who) => api.result(rc, who, kinds));
    add('GET', '/v1/images', 'Library: newest first, with search and filters', (rc, who) => api.imageLibrary(rc, who, studio));
    add('DELETE', '/v1/images', 'Delete several images', (rc, who) => api.imagesDelete(rc, who));
    add('PATCH', '/v1/images/:id', 'Rename or favourite an image', (rc, who) => api.patch(rc, who, studio, kinds));
    add('DELETE', '/v1/images/:id', 'Delete an image', (rc, who) => api.imageDelete(rc, who));
    add('GET', '/v1/images/:id/thumb', '512 px JPEG thumbnail', (rc, who) => api.imageThumb(rc, who));
    add('GET', '/v1/images/:id/file', 'Download as PNG, JPG or WebP, optionally resized', (rc, who) => api.imageFileRoute(rc, who));
    add('POST', '/v1/images/:id/cutout', 'Remove the background (a new image)', (rc, who) => api.imageCutout(rc, who, studio), { generation: true });
    add('POST', '/v1/images/:id/derive', 'Crop, rotate, flip or resize (a new image)', (rc, who) => api.imageDerive(rc, who, studio));
    add('POST', '/v1/images/:id/to-3d', 'Make a 3D model from an image', (rc, who) => api.imageTo3d(rc, who, studio), { generation: true });
  } else if (studio === '3d') {
    add('GET', '/v1/engines', 'Engines, their parameters and export formats', () => api.engines());
    add('POST', '/v1/assets', 'Generate 1 to 4 3D assets from images', (rc, who) => api.assetsCreate(rc, who, studio), create);
    add('GET', '/v1/jobs', 'Jobs, newest first', (rc, who) => api.list(rc, who, studio));
    add('PATCH', '/v1/jobs/:id', 'Rename a job', (rc, who) => api.patch(rc, who, studio, kinds));
    add('DELETE', '/v1/jobs/:id', 'Delete a finished job and its files', (rc, who) => api.remove(rc, who, kinds, 'Wait for the job to finish before deleting it'));
    add('GET', '/v1/jobs/:id/glb', 'GLB with default options', (rc, who) => api.assetGlb(rc, who));
    add('GET', '/v1/jobs/:id/geometry', 'Raw mesh (npz)', (rc, who) => api.assetGeometry(rc, who));
    add('POST', '/v1/jobs/:id/preview', 'Preview GLB for BuildOptions; 202 while a PBR bake runs', (rc, who) => api.assetPreview(rc, who));
    add('POST', '/v1/jobs/:id/export/:fmt', 'Export; a file, or 202 and an export to poll', (rc, who) => api.assetExport(rc, who));
    add('GET', '/v1/exports/:id', 'Export status', (rc, who) => api.exportStatus(rc, who));
    add('GET', '/v1/exports/:id/download', 'Download a finished export', (rc, who) => api.exportDownload(rc, who));
    add('POST', '/v1/jobs/:id/segment', 'Detect parts', (rc, who) => api.assetSegment(rc, who));
    add('GET', '/v1/jobs/:id/parts', 'Stored parts', (rc, who) => api.assetParts(rc, who));
    add('DELETE', '/v1/jobs/:id/parts', 'Forget the parts', (rc, who) => api.assetPartsDelete(rc, who));
    add('GET', '/v1/jobs/:id/thumb', 'Thumbnail', (rc, who) => api.assetThumb(rc, who));
    add('PUT', '/v1/jobs/:id/thumb', 'Upload a thumbnail (raw image body, at most 400000 bytes)', (rc, who) => api.assetThumbPut(rc, who), { bodyLimit: MIB });
    add('GET', '/v1/jobs/:id/input/:index', 'Prepared input image', (rc, who) => api.assetInput(rc, who));
  } else if (studio === 'sound') {
    add('POST', '/v1/sounds', 'Generate 1 to 4 sounds', (rc, who) => api.created(rc, studio, api.gen.sounds(api.caller(rc, who), body(rc))), { generation: true });
    add('GET', '/v1/jobs', 'Jobs, newest first', (rc, who) => api.list(rc, who, studio));
    add('PATCH', '/v1/jobs/:id', 'Rename a sound', (rc, who) => api.patch(rc, who, studio, kinds));
    add('DELETE', '/v1/jobs/:id', 'Delete a finished sound', (rc, who) => api.remove(rc, who, kinds, 'Wait for the sound to finish before deleting it'));
    add('GET', '/v1/jobs/:id/audio', 'Audio as wav, flac, mp3 or ogg, with export options', (rc, who) => api.soundAudio(rc, who));
    add('POST', '/v1/jobs/:id/clip', 'Keep or remove a selection (a new sound)', (rc, who) => api.soundClip(rc, who, studio));
    add('GET', '/v1/jobs/:id/peaks', 'Waveform peaks', (rc, who) => api.soundPeaks(rc, who));
  } else {
    add('POST', '/v1/videos', 'Generate 1 to 4 videos', (rc, who) => {
      const made = api.gen.videos(api.caller(rc, who), body(rc));
      const first = made[0]?.params.public ?? {};
      return api.created(rc, studio, made, { width: first.width, height: first.height, num_frames: first.num_frames, steps: first.steps, mode: first.mode });
    }, create);
    add('GET', '/v1/jobs', 'Jobs, newest first', (rc, who) => api.list(rc, who, studio));
    add('PATCH', '/v1/jobs/:id', 'Rename a video', (rc, who) => api.patch(rc, who, studio, kinds));
    add('DELETE', '/v1/jobs/:id', 'Delete a finished video', (rc, who) => api.remove(rc, who, kinds, 'Wait for the video to finish before deleting it'));
    add('GET', '/v1/jobs/:id/video', 'The MP4', (rc, who) => api.videoFile(rc, who));
    add('GET', '/v1/jobs/:id/poster', 'First frame (JPEG)', (rc, who) => api.videoPoster(rc, who));
    add('GET', '/v1/jobs/:id/last-frame', 'Last frame (PNG)', (rc, who) => api.videoLastFrame(rc, who));
    add('GET', '/v1/jobs/:id/inputs/:name', 'An input picture of the job', (rc, who) => api.videoInput(rc, who));
  }
  return table;
}

const TITLES: Record<Studio, string> = { images: 'Image Studio API', '3d': '3D Studio API', sound: 'Sound Studio API', video: 'Video Studio API' };

/** The documented routes of a legacy service (what `/docs` lists and the conformance tests walk). */
export function legacyDocs(api: Api, studio: Studio): DocRoute[] {
  return [
    ...legacyTable(api, studio).map(({ method, path, auth, summary }) => ({ method, path, auth, summary })),
    { method: 'GET', path: '/docs', auth: false, summary: 'This page' },
    { method: 'GET', path: '/openapi.json', auth: false, summary: 'Route list as OpenAPI' },
  ];
}

function openapi(studio: Studio, docs: DocRoute[]): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of docs) {
    const entry = (paths[docPath(route.path)] ??= {});
    entry[route.method.toLowerCase()] = { summary: route.summary, ...(route.auth ? { security: [{ HTTPBearer: [] }] } : {}), responses: { '200': { description: 'Successful Response' } } };
  }
  return { openapi: '3.1.0', info: { title: TITLES[studio], version: '1.0.0' }, paths, components: { securitySchemes: { HTTPBearer: { type: 'http', scheme: 'bearer' } } } };
}

function docsPage(studio: Studio, docs: DocRoute[]): string {
  const escape = (value: string): string => value.replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char] as string);
  const rows = docs.map((route) => `<tr><td><code>${route.method}</code></td><td><code>${escape(docPath(route.path))}</code></td><td>${route.auth ? 'Bearer key' : 'open'}</td><td>${escape(route.summary)}</td></tr>`).join('\n');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${TITLES[studio]}</title>
<style>body{font:15px/1.5 system-ui,sans-serif;margin:2rem auto;max-width:60rem;padding:0 1rem;color:#1c1c1c;background:#fafafa}table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:.35rem .6rem;border-bottom:1px solid #ddd;vertical-align:top}code{font:13px ui-monospace,monospace}@media(prefers-color-scheme:dark){body{color:#eee;background:#16181c}td,th{border-color:#333}}</style></head>
<body><h1>${TITLES[studio]}</h1>
<p>Send <code>Authorization: Bearer &lt;key&gt;</code> on every <code>/v1</code> route. Jobs are asynchronous: create one, poll its <code>status_url</code>, then fetch the result. Machine-readable list: <a href="openapi.json">openapi.json</a>.</p>
<table><thead><tr><th>Method</th><th>Path</th><th>Auth</th><th>What it does</th></tr></thead><tbody>
${rows}
</tbody></table></body></html>`;
}

/**
 * The `studio:<kind>` adapters: the legacy paths, request fields, answer shapes and status words of one old service,
 * as thin mappings onto the unified job system. Errors use the legacy `{"detail": "..."}` body.
 */
export function legacyRoutes(api: Api, studio: Studio): RouteDef[] {
  const profiles: ProfileSelector[] = [`studio:${studio}`];
  const scope = STUDIO_SCOPE[studio];
  const docs = legacyDocs(api, studio);
  // FastAPI's error body. A bad or missing key had this exact text on every legacy service.
  const renderError: RouteDef['renderError'] = (error) => ({ body: { detail: error.status === 401 ? 'Missing or invalid bearer token' : error.message } });
  const routes: RouteDef[] = legacyTable(api, studio).map((entry) => ({
    method: entry.method,
    path: entry.path,
    profiles,
    // The registry authenticates, before the body is read; `renderError` gives every refusal FastAPI's body.
    auth: entry.auth ? { scope } : 'public',
    renderError,
    bodyLimit: entry.bodyLimit,
    generation: entry.generation,
    stream: entry.stream,
    // The server's own `/health` (the LLM's) is registered for every profile; a studio answers its legacy service's.
    overrides: entry.path === '/health',
    handler: (rc) => {
      if (!entry.auth) return (entry.handler as (rc: RouteContext) => unknown)(rc);
      normalizeBody(rc);
      return entry.handler(rc, rc.principal as Principal);
    },
  }));
  routes.push({ method: 'GET', path: '/docs', profiles, auth: 'public', handler: (rc) => rc.reply.type('text/html; charset=utf-8').header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'").send(docsPage(studio, docs)) });
  routes.push({ method: 'GET', path: '/openapi.json', profiles, auth: 'public', handler: () => openapi(studio, docs) });
  return routes;
}

/** Unified routes a studio page needs: the shared job surface plus the routes of its own kind. */
const STUDIO_PATHS: Record<Studio, RegExp> = {
  images: /^\/v1\/(jobs(\/:id(\/(events|cancel|rerun|result|files\/\*|thumb))?)?|images(\/.*)?)$/,
  '3d': /^\/v1\/(jobs(\/:id(\/(events|cancel|rerun|result|files\/\*|glb|geometry|preview|export\/:fmt|segment|parts|thumb|input\/:index))?)?|assets|engines|exports\/.*)$/,
  sound: /^\/v1\/(jobs(\/:id(\/(events|cancel|rerun|result|files\/\*|thumb|audio|clip|peaks))?)?|sounds)$/,
  video: /^\/v1\/(jobs(\/:id(\/(events|cancel|rerun|result|files\/\*|thumb|video|poster|last-frame|inputs\/:name))?)?|videos)$/,
};

/**
 * What the single-studio page (the web UI's `studio.html`, served at `/` of a `studio:<kind>` listener) talks to:
 * `GET /api/studio/info` (public: which studio this is) and the unified routes of that kind below `/api/studio`
 * (`/api/studio/v1/jobs`, ...), with the unified shapes and errors. The legacy routes at `/v1/*` are untouched.
 * Auth is the API key, as on every studio listener (no session cookies there), with that studio's scope; a key sees
 * its own jobs of that studio's kinds only.
 */
export function studioPageRoutes(api: Api, version: string): RouteDef[] {
  const routes: RouteDef[] = [];
  for (const studio of Object.keys(STUDIO_PATHS) as Studio[]) {
    const profiles: ProfileSelector[] = [`studio:${studio}`];
    routes.push({ method: 'GET', path: '/api/studio/info', profiles, auth: 'public', handler: () => ({ kind: studio, title: TITLES[studio].replace(/ API$/, ''), version }) });
    // Built for this studio: its scope on every route, its kinds on the shared job routes (an `images` key gets 403
    // on the sound studio's `/api/studio/v1/jobs`, and no job of another kind is listed or served there).
    for (const def of unifiedRoutes(api, studio, profiles, '/api/studio')) if (STUDIO_PATHS[studio].test(def.path.slice('/api/studio'.length))) routes.push(def);
  }
  return routes;
}
