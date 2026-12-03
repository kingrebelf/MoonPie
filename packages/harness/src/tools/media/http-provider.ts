import { createParser, type EventSourceMessage } from 'eventsource-parser';
import { AbortError } from '../../util/async.js';
import { isTerminal, MediaError, type MediaBytes, type MediaFileRef, type MediaJob, type MediaJobKind, type MediaProvider, type DecisionsAnswer } from './provider.js';
import type { CapabilitiesResponse, MediaAddSoundRequest, MediaMusicVoiceRequest, MediaVoiceListing } from './types.js';
import { MODEL_LOADING_MAX_WAIT_MS, abortableSleep, modelLoadingOf } from '@moonpie/shared';

export interface HttpMediaProviderOptions {
  /** Server base URL, e.g. `http://127.0.0.1:7700` (a trailing `/v1` or `/` is accepted). */
  baseUrl: string;
  apiKey?: string;
  fetch?: typeof fetch;
  userAgent?: string;
  /** Poll interval when the events stream is unavailable. Default 1500 ms. */
  pollMs?: number;
  /** Extra headers on every request (`x-moonpie-incognito` for an incognito session, docs/INCOGNITO.md). */
  headers?: Record<string, string>;
}

const CREATE_PATH: Record<MediaJobKind, string> = {
  image: '/v1/images/generations',
  cutout: '/v1/images/cutout',
  upscale: '/v1/images/upscale',
  '3d': '/v1/assets',
  sound: '/v1/sounds',
  music: '/v1/music',
  video: '/v1/videos',
  render: '/v1/renders',
};

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AbortError());
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new AbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/** The media provider over the Moon-Pie HTTP API (`docs/API.md`, Generators). */
export class HttpMediaProvider implements MediaProvider {
  private readonly base: string;
  private readonly doFetch: typeof fetch;

  constructor(private readonly options: HttpMediaProviderOptions) {
    this.base = options.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
    this.doFetch = options.fetch ?? fetch;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = { 'user-agent': this.options.userAgent ?? 'moonpie-harness', ...this.options.headers, ...extra };
    if (this.options.apiKey) headers.authorization = `Bearer ${this.options.apiKey}`;
    return headers;
  }

  private async request(path: string, init: { method?: string; json?: unknown; signal?: AbortSignal; accept?: string } = {}): Promise<Response> {
    const headers = this.headers(init.accept ? { accept: init.accept } : {});
    let body: string | undefined;
    if (init.json !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(init.json);
    }
    // A cold model on a synchronous route (`/v1/audio/speech`) answers `503 model_loading` with `Retry-After`: the
    // same request goes again when the server says, for up to `MODEL_LOADING_MAX_WAIT_MS`.
    const started = Date.now();
    for (;;) {
      let res: Response;
      try {
        res = await this.doFetch(`${this.base}${path}`, { method: init.method ?? (body !== undefined ? 'POST' : 'GET'), headers, body, signal: init.signal });
      } catch (error) {
        if (init.signal?.aborted) throw new AbortError();
        throw new MediaError(`The Moon-Pie server could not be reached: ${(error as Error).message}`, 0, 'unreachable');
      }
      if (res.ok) return res;
      if (res.status === 503) {
        const retry = Number(res.headers.get('retry-after'));
        const loading = modelLoadingOf(503, await res.clone().json().catch(() => null), Number.isFinite(retry) && retry >= 0 ? retry : null);
        if (loading && Date.now() - started + loading.retryAfterS * 1000 <= this.maxLoadingWaitMs) {
          try {
            await abortableSleep(loading.retryAfterS * 1000, init.signal);
          } catch {
            throw new AbortError();
          }
          continue;
        }
      }
      throw await errorOf(res);
    }
  }

  /** How long a request waits for a cold model in all (tests make it short). */
  maxLoadingWaitMs = MODEL_LOADING_MAX_WAIT_MS;

  private async json<T>(path: string, init: Parameters<HttpMediaProvider['request']>[1] = {}): Promise<T> {
    return (await (await this.request(path, init)).json()) as T;
  }

  async capabilities(signal?: AbortSignal): Promise<CapabilitiesResponse | null> {
    try {
      return await this.json<CapabilitiesResponse>('/v1/capabilities', { signal });
    } catch (error) {
      // No route (an older server) or no generator scope: no media tools.
      if (error instanceof MediaError && [401, 403, 404].includes(error.status)) return null;
      throw error;
    }
  }

  async create(kind: MediaJobKind, body: Record<string, unknown>, signal?: AbortSignal): Promise<MediaJob[]> {
    const created = await this.json<MediaJob & { jobs?: MediaJob[] }>(CREATE_PATH[kind], { json: body, signal });
    return created.jobs?.length ? created.jobs : [created];
  }

  job(id: string, signal?: AbortSignal): Promise<MediaJob> {
    return this.json<MediaJob>(`/v1/jobs/${encodeURIComponent(id)}`, { signal });
  }

  /** Follow `/v1/jobs/{id}/events`; on any stream failure fall back to polling. */
  async follow(id: string, onUpdate: (job: MediaJob) => void, signal: AbortSignal): Promise<MediaJob> {
    let current: MediaJob = await this.job(id, signal);
    onUpdate(current);
    if (isTerminal(current.state)) return current;
    try {
      const res = await this.request(`/v1/jobs/${encodeURIComponent(id)}/events`, { signal, accept: 'text/event-stream' });
      if (!res.body) throw new Error('no body');
      let done: MediaJob | null = null;
      const parser = createParser({
        onEvent: (message: EventSourceMessage) => {
          let data: Record<string, unknown>;
          try {
            data = JSON.parse(message.data) as Record<string, unknown>;
          } catch {
            return;
          }
          if (data.type === 'done' && data.job) {
            done = data.job as MediaJob;
            onUpdate(done);
          } else if (data.type === 'state' && typeof data.state === 'string') {
            current = { ...current, state: data.state as MediaJob['state'] };
            onUpdate(current);
          } else if (data.type === 'progress') {
            current = { ...current, progress: typeof data.progress === 'number' ? data.progress : current.progress, message: typeof data.message === 'string' ? data.message : current.message };
            onUpdate(current);
          }
        },
      });
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let lastPoll = Date.now();
      for (;;) {
        const { value, done: end } = await reader.read();
        if (end) break;
        parser.feed(decoder.decode(value, { stream: true }));
        if (done) break;
        // The stream has no queue position: refresh it now and then while waiting.
        if ((current.state === 'queued' || current.state === 'loading') && Date.now() - lastPoll > 5000) {
          lastPoll = Date.now();
          current = { ...current, ...(await this.job(id, signal)) };
          onUpdate(current);
        }
      }
      void reader.cancel().catch(() => undefined);
      if (done) return done;
    } catch (error) {
      if (signal.aborted) throw new AbortError();
      if (error instanceof MediaError && error.status === 404) throw error;
    }
    return this.poll(id, onUpdate, signal);
  }

  private async poll(id: string, onUpdate: (job: MediaJob) => void, signal: AbortSignal): Promise<MediaJob> {
    for (;;) {
      const job = await this.job(id, signal);
      onUpdate(job);
      if (isTerminal(job.state)) return job;
      await sleep(this.options.pollMs ?? 1500, signal);
    }
  }

  async cancel(id: string): Promise<void> {
    await this.request(`/v1/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST' }).catch(() => undefined);
  }

  async file(id: string, which: MediaFileRef, signal?: AbortSignal): Promise<MediaBytes> {
    const enc = encodeURIComponent(id);
    const path =
      which === 'result' ? `/v1/jobs/${enc}/result`
      : which === 'glb' ? `/v1/jobs/${enc}/glb`
      : which === 'poster' ? `/v1/jobs/${enc}/poster`
      : 'audio' in which ? `/v1/jobs/${enc}/audio?format=${encodeURIComponent(which.audio)}`
      : `/v1/jobs/${enc}/files/${encodeURIComponent(which.name)}`;
    return bytesOf(await this.request(path, { signal }));
  }

  async export3d(id: string, format: string, signal?: AbortSignal, onUpdate?: (message: string) => void): Promise<MediaBytes> {
    if (format === 'glb') return this.file(id, 'glb', signal);
    const res = await this.request(`/v1/jobs/${encodeURIComponent(id)}/export/${encodeURIComponent(format)}`, { method: 'POST', json: {}, signal });
    if (res.status !== 202) return bytesOf(res);
    let view = (await res.json()) as { id: string; status: string; message?: string; error?: string };
    while (view.status !== 'succeeded') {
      if (view.status === 'failed') throw new MediaError(`The ${format} export failed: ${view.error ?? 'unknown error'}`);
      onUpdate?.(view.message ?? 'Exporting');
      await sleep(2000, signal);
      view = await this.json(`/v1/exports/${encodeURIComponent(view.id)}`, { signal });
    }
    return bytesOf(await this.request(`/v1/exports/${encodeURIComponent(view.id)}/download`, { signal }));
  }

  async speech(body: Record<string, unknown>, signal?: AbortSignal): Promise<MediaBytes> {
    return bytesOf(await this.request('/v1/audio/speech', { json: body, signal }));
  }

  /** `GET /v1/audio/voices` (scope `voice`): built-in voices and the caller's voice library. */
  voices(signal?: AbortSignal): Promise<MediaVoiceListing> {
    return this.json<MediaVoiceListing>('/v1/audio/voices', { signal });
  }

  /** `POST /v1/music/voice` (scope `sound`): a finished song sung again in a cloned voice of the caller's library. */
  async musicVoice(body: MediaMusicVoiceRequest, signal?: AbortSignal): Promise<MediaJob[]> {
    const created = await this.json<MediaJob & { jobs?: MediaJob[] }>('/v1/music/voice', { json: body, signal });
    return created.jobs?.length ? created.jobs : [created];
  }

  /** Foley (scopes `video` and `sound`): the proposed cue sheet when none is given, then the new clip's job. */
  async addSound(body: MediaAddSoundRequest, signal?: AbortSignal): Promise<MediaJob[]> {
    const id = encodeURIComponent(body.video);
    let cues: unknown[] | undefined = body.cues;
    let saw: string | undefined;
    if (!cues?.length) {
      const proposal = await this.json<{ cues: unknown[]; saw?: string }>(`/v1/jobs/${id}/foley/cues`, { json: {}, signal });
      cues = proposal.cues;
      saw = proposal.saw;
    }
    const created = await this.json<MediaJob & { jobs?: MediaJob[] }>(`/v1/jobs/${id}/foley`, { json: { cues, ...(saw ? { saw } : {}), ...(body.name ? { name: body.name } : {}) }, signal });
    return created.jobs?.length ? created.jobs : [created];
  }

  async decide(body: { state: unknown; questions: Record<string, unknown> }, signal?: AbortSignal): Promise<DecisionsAnswer> {
    return this.json<DecisionsAnswer>('/v1/decisions', { json: body, signal });
  }
}

async function bytesOf(res: Response): Promise<MediaBytes> {
  const bytes = new Uint8Array(await res.arrayBuffer());
  const disposition = res.headers.get('content-disposition') ?? '';
  const name = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition)?.[1];
  return { bytes, mime: (res.headers.get('content-type') ?? 'application/octet-stream').split(';')[0]!.trim(), ...(name ? { name: decodeURIComponent(name) } : {}) };
}

async function errorOf(res: Response): Promise<MediaError> {
  let message = `The server answered ${res.status}`;
  let code = `http_${res.status}`;
  try {
    const body = (await res.json()) as { error?: { code?: string; message?: string } | string; detail?: string };
    if (body.error && typeof body.error === 'object') {
      message = body.error.message ?? message;
      code = body.error.code ?? code;
    } else if (typeof body.error === 'string') message = body.error;
    else if (typeof body.detail === 'string') message = body.detail;
  } catch {
    /* not JSON */
  }
  return new MediaError(message, res.status, code);
}
