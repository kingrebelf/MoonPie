/**
 * The Studio's Avatar studio in main: every `/v1/avatars/profiles*` and `/v1/avatars/videos*` call of the active server
 * with the key (which never reaches the renderer). Channels and their validation are in shared/avatar-studio-api.ts.
 * Clips go up as the raw request body; media (posters, idle loops, finished videos) come back as bytes.
 */
import type { AvatarLiveLook, AvatarProfileView, AvatarVideoView, JobCreated, TranslateOptions, TranslatePreview } from '@moonpie/shared';
import type { AvatarStudioChannel } from '../shared/avatar-studio-api.js';
import type { Handlers } from './ipc.js';
import { genFetch, genJson } from './media.js';
import type { ServerAuth } from './server-api.js';

const P = '/v1/avatars/profiles';
const V = '/v1/avatars/videos';
const enc = encodeURIComponent;

export interface AvatarStudioDeps {
  auth: () => ServerAuth;
  /** For tests: replaces the HTTP call. */
  request?: (auth: ServerAuth, route: string, init: { method?: string; json?: unknown; body?: Uint8Array; headers?: Record<string, string> }) => Promise<unknown>;
}

export function avatarStudioHandlers(deps: AvatarStudioDeps): Pick<Handlers, AvatarStudioChannel> {
  const call = async <T>(route: string, init: { method?: string; json?: unknown; body?: Uint8Array; headers?: Record<string, string>; timeoutMs?: number } = {}): Promise<T> => {
    const auth = deps.auth();
    if (deps.request) return (await deps.request(auth, route, init)) as T;
    if (init.method === 'DELETE') {
      await genFetch(auth, route, { method: 'DELETE', timeoutMs: init.timeoutMs ?? 30_000 });
      return undefined as T;
    }
    return genJson<T>(auth, route, {
      ...(init.method ? { method: init.method } : {}),
      ...(init.json !== undefined ? { json: init.json } : {}),
      ...(init.body ? { body: init.body as unknown as BodyInit } : {}),
      ...(init.headers ? { headers: init.headers } : {}),
      timeoutMs: init.timeoutMs ?? 60_000,
    });
  };
  return {
    'avatarStudio.profiles': async () => (await call<{ profiles: AvatarProfileView[] }>(P)).profiles,
    'avatarStudio.profile': ({ id }) => call<AvatarProfileView>(`${P}/${enc(id)}`),
    'avatarStudio.profileCreate': (body) => call<AvatarProfileView>(P, { method: 'POST', json: body }),
    'avatarStudio.profileUpdate': ({ id, patch }) => call<AvatarProfileView>(`${P}/${enc(id)}`, { method: 'PATCH', json: patch }),
    'avatarStudio.profileRemove': ({ id }) => call<void>(`${P}/${enc(id)}`, { method: 'DELETE' }),
    'avatarStudio.clipUpload': ({ id, data, mime, name, step, filename }) => {
      const query = new URLSearchParams();
      if (name) query.set('name', name);
      if (step) query.set('step', step);
      if (filename) query.set('filename', filename);
      return call<unknown>(`${P}/${enc(id)}/clips?${query.toString()}`, { method: 'POST', body: data, headers: { 'Content-Type': mime || 'application/octet-stream' }, timeoutMs: 15 * 60_000 });
    },
    'avatarStudio.clipRemove': ({ id, clip }) => call<void>(`${P}/${enc(id)}/clips/${enc(clip)}`, { method: 'DELETE' }),
    'avatarStudio.prepare': ({ id, force }) => call<unknown>(`${P}/${enc(id)}/prepare`, { method: 'POST', json: { force: force === true } }),
    'avatarStudio.train': ({ id, ...body }) => call<JobCreated>(`${P}/${enc(id)}/train`, { method: 'POST', json: body }),
    'avatarStudio.liveLook': ({ id, source }) => call<AvatarLiveLook>(`${P}/${enc(id)}/live-look`, { method: 'POST', json: { source }, timeoutMs: 120_000 }),
    'avatarStudio.videos': async (input) => (await call<{ videos: AvatarVideoView[] }>(input?.profile ? `${V}?profile=${enc(input.profile)}` : V)).videos,
    'avatarStudio.videoCreate': (body) => call<AvatarVideoView>(V, { method: 'POST', json: body, timeoutMs: 5 * 60_000 }),
    'avatarStudio.videoCancel': async ({ id }) => {
      await call<unknown>(`/v1/jobs/${enc(id)}/cancel`, { method: 'POST', json: {} });
    },
    'avatarStudio.videoRemove': ({ id }) => call<void>(`/v1/jobs/${enc(id)}`, { method: 'DELETE' }),
    'avatarStudio.translateOptions': ({ id }) => call<TranslateOptions>(`${V}/${enc(id)}/translate`),
    'avatarStudio.translatePreview': ({ id, ...body }) => call<TranslatePreview>(`${V}/${enc(id)}/translate/preview`, { method: 'POST', json: body, timeoutMs: 10 * 60_000 }),
    'avatarStudio.translate': ({ id, ...body }) => call<{ jobs: { id: string; name?: string | null }[] }>(`${V}/${enc(id)}/translate`, { method: 'POST', json: body, timeoutMs: 120_000 }),
    'avatarStudio.media': async ({ path }) => {
      const auth = deps.auth();
      if (deps.request) return (await deps.request(auth, path, {})) as { data: Uint8Array; mime: string };
      const res = await genFetch(auth, path, { timeoutMs: 10 * 60_000 });
      return { data: new Uint8Array(await res.arrayBuffer()), mime: res.headers.get('content-type') ?? 'application/octet-stream' };
    },
  };
}
