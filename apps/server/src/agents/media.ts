import { readFile } from 'node:fs/promises';
import type { IncognitoTag } from '@moonpie/shared';
import { extname } from 'node:path';
import { AbortError, createMediaTools, isTerminal, MediaError, type CapabilitiesResponse, type DecisionsAnswer, type MediaBytes, type MediaFileRef, type MediaJob, type MediaJobKind, type MediaAddSoundRequest, type MediaMusicVoiceRequest, type MediaProvider, type MediaVoiceListing, type Tool } from '@moonpie/harness';
import { randomUUID } from 'node:crypto';
import { ROUTES, type PriorityClass, type Scope } from '@moonpie/shared';
import { upstreamMessage } from '../decisions/routes.js';
import { principalAllows, type Principal } from '../auth/principal.js';
import { voiceSwapOptions, type Caller } from '../generators/kinds.js';
import type { GeneratorsExtension } from '../generators/index.js';
import { toApiError } from '../http/errors.js';

/**
 * The media tools for server-side agent sessions (web Agents page, schedules, fleets, channels).
 *
 * The provider calls the generators' job system in process, as the session's owner: the same scope checks as the
 * HTTP routes (a kind the owner's key has no scope for is refused), the same per-key daily quota and `max_active`
 * (`JobService.admit`, inside `Generators`), the key's queue class (fleets ask for `batch`, never above the key's), and
 * the same accounting (every job is recorded under the owner's key). The principal is looked up on every call, so a
 * disabled or deleted key stops its agents' generations too. Outputs come back as bytes; the harness tool writes them
 * into the project through the session's `SandboxedEnvironment`, i.e. through `SafeFs` and the project's quota.
 */

const KIND_SCOPE: Record<MediaJobKind | 'voice', Scope> = { image: 'images', cutout: 'images', upscale: 'images', '3d': '3d', sound: 'sound', music: 'sound', video: 'video', render: 'render', voice: 'voice' };
const MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.flac': 'audio/flac', '.opus': 'audio/opus', '.aac': 'audio/aac', '.pcm': 'audio/pcm', '.mp4': 'video/mp4', '.glb': 'model/gltf-binary', '.zip': 'application/zip', '.exr': 'image/x-exr', '.json': 'application/json' };

function mediaError(error: unknown): Error {
  if (error instanceof AbortError || error instanceof MediaError) return error;
  const api = toApiError(error);
  return new MediaError(api.message, api.status, api.code);
}

async function bytes(path: string): Promise<MediaBytes> {
  return { bytes: new Uint8Array(await readFile(path)), mime: MIME[extname(path).toLowerCase()] ?? 'application/octet-stream', name: path.split('/').pop() };
}

export class InProcessMediaProvider implements MediaProvider {
  constructor(
    private readonly generators: GeneratorsExtension,
    private readonly principal: () => Principal,
    private readonly priority?: PriorityClass,
    /** An incognito session's media: kept in memory and the ephemeral area, never in the library. */
    private readonly incognito: IncognitoTag | null = null,
  ) {}

  private parts() {
    const { api, jobs, capabilities } = this.generators;
    if (!api || !jobs || !capabilities) throw new MediaError('The generators are not running on this server', 503, 'model_unavailable');
    return { api, jobs, capabilities };
  }

  private caller(): { caller: Caller; principal: Principal } {
    const principal = this.principal();
    return { principal, caller: { principal, cls: this.parts().jobs.classFor(principal, this.priority), incognito: this.incognito } };
  }

  private require(principal: Principal, kind: MediaJobKind | 'voice'): void {
    const scope = KIND_SCOPE[kind];
    if (!principalAllows(principal, scope)) throw new MediaError(`This session's key does not have the ${scope} scope`, 403, 'scope_denied');
  }

  private view(id: string, principal: Principal): MediaJob {
    const { api } = this.parts();
    return api.view(api.job(principal, id)) as unknown as MediaJob;
  }

  async capabilities(): Promise<CapabilitiesResponse | null> {
    if (!this.generators.capabilities) return null;
    return this.generators.capabilities.build(this.principal()) as unknown as CapabilitiesResponse;
  }

  async create(kind: MediaJobKind, body: Record<string, unknown>): Promise<MediaJob[]> {
    const { api } = this.parts();
    const { caller, principal } = this.caller();
    this.require(principal, kind);
    try {
      let records;
      switch (kind) {
        case 'image':
          records = api.gen.images(caller, body);
          break;
        case 'cutout':
          records = [api.gen.cutout(caller, typeof body.image_id === 'string' ? { record: api.job(principal, body.image_id, ['image', 'cutout'], 'Unknown image id') } : { image: body.image }, { name: typeof body.name === 'string' ? body.name.slice(0, 80) : null })];
          break;
        case 'upscale':
          records = [api.gen.upscale(caller, typeof body.image_id === 'string' ? api.job(principal, body.image_id, ['image', 'cutout'], 'Unknown image id') : { image: body.image }, body)];
          break;
        case '3d':
          records = await api.gen.assets(caller, body);
          break;
        case 'sound':
          records = api.gen.sounds(caller, body);
          break;
        case 'music':
          // Songs take minutes: one take unless the tool asks for more (the Studio's `music_variations` is for people).
          records = api.gen.music(caller, body, { engine: 'ace', variations: 1 });
          // Agents' songs get a draft cover too (covers.ts), like the Studio's.
          api.covers?.afterSongs(caller, records, body);
          break;
        case 'video':
          records = api.gen.videos(caller, body);
          break;
        case 'render': {
          const render = this.generators.render;
          if (!render) throw new MediaError('Rendering is not available on this server', 503, 'model_unavailable');
          if (this.incognito) throw new MediaError('A render is not available in an incognito session', 409, 'conflict');
          records = [render.submit(principal, caller, body)];
          break;
        }
      }
      return records.map((record) => api.view(record) as unknown as MediaJob);
    } catch (error) {
      throw mediaError(error);
    }
  }

  async job(id: string): Promise<MediaJob> {
    try {
      return this.view(id, this.principal());
    } catch (error) {
      throw mediaError(error);
    }
  }

  follow(id: string, onUpdate: (job: MediaJob) => void, signal: AbortSignal): Promise<MediaJob> {
    const { jobs } = this.parts();
    const principal = this.principal();
    return new Promise<MediaJob>((resolve, reject) => {
      let unsubscribe = (): void => undefined;
      let timer: NodeJS.Timeout | undefined;
      const finish = (error: Error | null, job?: MediaJob): void => {
        unsubscribe();
        clearInterval(timer);
        signal.removeEventListener('abort', onAbort);
        if (error) reject(error);
        else resolve(job as MediaJob);
      };
      const onAbort = (): void => finish(new AbortError());
      const check = (): void => {
        try {
          const view = this.view(id, principal);
          onUpdate(view);
          if (isTerminal(view.state)) finish(null, view);
        } catch (error) {
          finish(mediaError(error));
        }
      };
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
      unsubscribe = jobs.subscribe(id, () => check());
      // The queue position changes without a job event: look again now and then while waiting.
      timer = setInterval(check, 3000);
      timer.unref?.();
      check();
    });
  }

  async cancel(id: string): Promise<void> {
    const { jobs, api } = this.parts();
    try {
      api.job(this.principal(), id);
      await jobs.cancel(id);
    } catch {
      /* gone or not ours: nothing to cancel */
    }
  }

  async file(id: string, which: MediaFileRef): Promise<MediaBytes> {
    const { api } = this.parts();
    const { caller, principal } = this.caller();
    try {
      if (which === 'glb') return await bytes(await api.inProcessExport(caller, principal, id, 'glb'));
      if (which === 'result' || which === 'poster') return await bytes(api.inProcessResult(principal, id, which));
      if ('audio' in which) return await bytes(await api.inProcessAudio(caller, principal, id, which.audio));
      const record = api.job(principal, id);
      const path = this.parts().jobs.file(record, which.name);
      if (!path) throw new MediaError(`No file ${which.name}`, 404, 'not_found');
      return await bytes(path);
    } catch (error) {
      throw mediaError(error);
    }
  }

  async export3d(id: string, format: string, signal?: AbortSignal): Promise<MediaBytes> {
    const { api } = this.parts();
    const { caller, principal } = this.caller();
    try {
      const path = await api.inProcessExport(caller, principal, id, format);
      if (signal?.aborted) throw new AbortError();
      return await bytes(path);
    } catch (error) {
      throw mediaError(error);
    }
  }

  async speech(body: Record<string, unknown>, signal?: AbortSignal): Promise<MediaBytes> {
    const { api } = this.parts();
    const { caller, principal } = this.caller();
    this.require(principal, 'voice');
    try {
      const done = await api.inProcessSpeech(caller, body, signal);
      return await bytes(done.path);
    } catch (error) {
      if (signal?.aborted) throw new AbortError();
      throw mediaError(error);
    }
  }

  /**
   * `GET /v1/audio/voices` as the session's owner (scope `voice`): built-in voices and the owner's voice library. The
   * library lists only the owner's own voices and shared ones, never another user's.
   */
  async voices(): Promise<MediaVoiceListing> {
    const { api } = this.parts();
    const { caller, principal } = this.caller();
    this.require(principal, 'voice');
    try {
      return (await api.speechVoicesList(principal, caller.cls)) as unknown as MediaVoiceListing;
    } catch (error) {
      throw mediaError(error);
    }
  }

  /**
   * `POST /v1/music/voice` as the session's owner (scope `sound`): one of the owner's finished songs sung again in a
   * cloned voice of the owner's library. Same checks, quota and accounting as the route.
   */
  async musicVoice(body: MediaMusicVoiceRequest): Promise<MediaJob[]> {
    const { api } = this.parts();
    const { caller, principal } = this.caller();
    this.require(principal, 'music');
    try {
      if (typeof body.job_id !== 'string') throw new MediaError('job_id must be the id of a finished song', 422, 'invalid_request');
      const song = api.job(principal, body.job_id, ['music'], 'Unknown song id');
      const voice = api.swapVoice(principal, body.voice);
      const record = api.gen.musicVoice(caller, song, voice, voiceSwapOptions(body as unknown as Record<string, unknown>, ''));
      return [api.view(record) as unknown as MediaJob];
    } catch (error) {
      throw mediaError(error);
    }
  }

  /**
   * Foley as the session's owner (scopes `video` and `sound`): the clip's proposed cue sheet when the tool sends no
   * cues, then `POST /v1/jobs/{id}/foley`'s new video job. Same checks, quota and accounting as the routes.
   */
  async addSound(body: MediaAddSoundRequest, signal?: AbortSignal): Promise<MediaJob[]> {
    const { api } = this.parts();
    const foley = this.generators.foley;
    if (!foley) throw new MediaError('Adding sound to videos is not available on this server', 503, 'model_unavailable');
    const { caller, principal } = this.caller();
    this.require(principal, 'video');
    this.require(principal, 'sound');
    try {
      if (typeof body.video !== 'string') throw new MediaError('video must be the id of a finished video', 422, 'invalid_request');
      if (this.incognito) throw new MediaError('Sound cannot be added to a video in an incognito session: the new clip is stored by design', 409, 'incognito_unavailable');
      let cues: unknown = body.cues;
      let saw: string | undefined;
      if (!Array.isArray(cues) || cues.length === 0) {
        const proposal = await foley.propose(principal, body.video, {}, { incognito: false, signal: signal ?? new AbortController().signal });
        cues = proposal.cues;
        saw = proposal.saw;
      }
      const record = await foley.make(caller, principal, body.video, { cues, ...(saw ? { saw } : {}), ...(body.name ? { name: body.name } : {}) });
      return [api.view(record) as unknown as MediaJob];
    } catch (error) {
      if (signal?.aborted) throw new AbortError();
      throw mediaError(error);
    }
  }

  /** OpenJev (`/v1/decisions`) as the session's owner: same scope, limits and accounting as the HTTP route. */
  async decide(body: { state: unknown; questions: Record<string, unknown> }, signal?: AbortSignal): Promise<DecisionsAnswer> {
    const service = this.generators.capabilities?.decisions;
    if (!service) throw new MediaError('Decisions are not available on this server', 503, 'model_unavailable');
    const principal = this.principal();
    if (!principalAllows(principal, 'decisions')) throw new MediaError("This session's key does not have the decisions scope", 403, 'scope_denied');
    try {
      const answer = await service.execute(body, Buffer.byteLength(JSON.stringify(body)), { principal, requestId: `dec_${randomUUID().replace(/-/g, '').slice(0, 24)}`, route: ROUTES.decisions, clientIp: null, signal: signal ?? new AbortController().signal });
      if (answer.status >= 400 || !answer.body || typeof answer.body !== 'object') throw new MediaError(`OpenJev refused the request: ${upstreamMessage(answer.body, answer.status)}`, answer.status, 'upstream_error');
      return answer.body as DecisionsAnswer;
    } catch (error) {
      if (signal?.aborted) throw new AbortError();
      throw mediaError(error);
    }
  }
}

/**
 * The media tools for one session's agent, built from what is installed and what the owner may use right now. Empty
 * when the generators are off, nothing is installed, or the owner has no generator scope.
 */
export function serverMediaTools(generators: GeneratorsExtension | undefined, principal: () => Principal, priority?: PriorityClass, incognito: IncognitoTag | null = null): Tool[] {
  if (!generators?.capabilities) return [];
  let capabilities: CapabilitiesResponse;
  try {
    capabilities = generators.capabilities.build(principal()) as unknown as CapabilitiesResponse;
  } catch {
    return [];
  }
  if (!capabilities.generators.some((g) => g.allowed && g.state !== 'failed' && g.kind !== 'avatar')) return [];
  return createMediaTools({ provider: new InProcessMediaProvider(generators, principal, priority, incognito), capabilities });
}
