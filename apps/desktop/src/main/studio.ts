/**
 * The Studio screen's side in main: every generator call of the active server (create, jobs, files, exports,
 * speech, voices, the avatar's power) over HTTP with the key, which never reaches the renderer. Files come back as
 * bytes (the renderer makes `blob:` URLs of them), downloads go through the native save dialog, and "Send to
 * session" copies a result into a session's workspace under `media/<kind>/`.
 *
 * Incognito (docs/INCOGNITO.md): with the switch on, every request carries the incognito header of one studio
 * incognito session (the server keeps its jobs out of the library and lists only them back), downloads go to a
 * temporary folder instead of the save dialog, and turning it off (or closing the window) ends it everywhere.
 */
import { app, dialog, type BrowserWindow } from 'electron';
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import type { z } from 'zod';
import { newIncognitoSessionId } from '@moonpie/shared';
import type { SessionInfo } from '../shared/types.js';
import { endIncognito, incognitoAuth, IncognitoArea } from './incognito.js';
import type { SweepAxis, SweepCreated, SweepKind, SweepSummary, SweepTidyResult, SweepView } from '@moonpie/shared';
import type { MusicMixView, VoiceGuideStep, VoiceModelInfo, VoiceProfile, VoiceProfileLimits, VoiceSample } from '@moonpie/shared';
import type { AvatarState, BuiltinVoice, DecisionsResponse, DecisionsStatus, EngineList, JobCreated, JobList, JobView, MusicEngineList, MusicLyrics, TranslateOptions, TranslatePreview, VoiceCreated, VoiceLibraryEntry, VoiceList } from '@moonpie/shared';
import { jobFileStem, mainExt, mediaDirOf, type BulkRemoveResult, type JobFileWhich, type MediaBytes, type MediaChannel, type MusicLyricsRequestSchema, type MusicStemsRequestSchema, type StudioDecision, type StudioDecisionsStatus, type StudioIncognito, type StudioRerun, type SpeechRequestSchema, type StudioCreateKind, type StudioDeriveSchema, type StudioAsciiSchema, type StudioVoices, type TranslatePreviewSchema, type TranslateSchema, type VoiceBlendSchema, type VoiceCreateSchema, type VoiceOption, type VoiceUpdateSchema, type MusicMixRenderSchema, type MusicMixSaveSchema, type VoiceProfileCreateSchema, type VoiceSampleAddSchema, type VoiceSamplePatchSchema, type VoiceTrainSchema } from '../shared/media.js';
import { exportFileExt } from '../shared/export3d.js';
import { AppError, type AppContext } from './context.js';
import type { Handlers } from './ipc.js';
import { GenHttpError, genFetch, genJson, mimeOf, stopModelLoadingWaits, type MediaService } from './media.js';
import { readSse, type ServerAuth } from './server-api.js';
import type { Servers } from './servers.js';
import { downloadMany, favoriteMany, musicVoice, removeMany, rename, type GalleryIo, type MusicVoiceInput } from './studio-gallery.js';
import type { BulkDeleteResult, BulkDownloadResult, BulkResult } from '../shared/gallery.js';

export const CREATE_ROUTE: Record<StudioCreateKind, string> = {
  image: '/v1/images/generations',
  cutout: '/v1/images/cutout',
  '3d': '/v1/assets',
  sound: '/v1/sounds',
  music: '/v1/music',
  video: '/v1/videos',
  /** Repaint, cover or extend a finished song (ACE-Step). */
  'music-edit': '/v1/music/edit',
  /** A long text or a multi-voice script, one background job (the Voice tab's script mode). */
  narration: '/v1/audio/narrations',
};

/**
 * A string `moonpie-job:<id>` in a create body stands for that job's result picture (a gallery item); for a video,
 * its poster (first frame), or with `#last` its last frame (the start of the next clip).
 */
export const JOB_REF = /^moonpie-job:([A-Za-z0-9_-]{1,80})(#last)?$/;
/** The key of a reference in `jobRefs` / `replaceJobRefs`: the job id, plus `#last` for a video's last frame. */
const refKey = (m: RegExpExecArray): string => `${m[1]!}${m[2] ?? ''}`;

/** Every `moonpie-job:` reference in a body, depth first. */
export function jobRefs(value: unknown, out = new Set<string>()): Set<string> {
  if (typeof value === 'string') {
    const m = JOB_REF.exec(value);
    if (m) out.add(refKey(m));
  } else if (Array.isArray(value)) for (const v of value) jobRefs(v, out);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) jobRefs(v, out);
  return out;
}

/** The body with each reference replaced (pure; `urls` maps job id to a data URL). */
export function replaceJobRefs(value: unknown, urls: Map<string, string>): unknown {
  if (typeof value === 'string') {
    const m = JOB_REF.exec(value);
    return m ? (urls.get(refKey(m)) ?? value) : value;
  }
  if (Array.isArray(value)) return value.map((v) => replaceJobRefs(v, urls));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, replaceJobRefs(v, urls)]));
  return value;
}

/** The server route of one file of a job. */
export function fileRoute(jobId: string, which: JobFileWhich, name?: string): string {
  const id = encodeURIComponent(jobId);
  switch (which) {
    case 'result':
      return `/v1/jobs/${id}/result`;
    case 'thumb':
      return `/v1/jobs/${id}/thumb`;
    case 'glb':
      return `/v1/jobs/${id}/glb`;
    case 'audio':
      return `/v1/jobs/${id}/audio`;
    case 'video':
      return `/v1/jobs/${id}/video`;
    case 'poster':
      return `/v1/jobs/${id}/poster`;
    case 'last':
      return `/v1/jobs/${id}/last-frame`;
    case 'cover':
      // A song's cover art (512 px JPEG); `name` is only the version, so a new cover is a new cache entry.
      return `/v1/music/${id}/cover?size=512${name ? `&version=${encodeURIComponent(name)}` : ''}`;
    case 'file':
      if (!name) throw new AppError('invalid_request', 'Which file?');
      return `/v1/jobs/${id}/files/${encodeURIComponent(name)}`;
  }
}

/** The file that stands for a job: the GLB of a 3D model, the result of anything else. */
export const mainWhich = (job: Pick<JobView, 'kind'>): JobFileWhich => (job.kind === '3d' ? 'glb' : 'result');

function nameFrom(res: Response, fallback: string): string {
  const cd = res.headers.get('content-disposition') ?? '';
  const m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(cd);
  const n = m ? decodeURIComponent(m[1]!).replace(/[/\\]/g, '_') : '';
  return n || fallback;
}

/** `GET /v1/audio/voices` as the Voice tab uses it (pure; older servers send less). */
export function voicesView(list: Partial<VoiceList>): StudioVoices {
  const data = (list.data ?? []) as BuiltinVoice[];
  const library = list.library ?? [];
  const libraryIds = new Set(library.map((v) => v.id));
  const voices: VoiceOption[] = data.filter((v) => !libraryIds.has(v.id)).map((v) => ({ id: v.id, name: v.name ?? v.id, ...(v.language ? { language: v.language } : {}), ...(v.gender ? { gender: v.gender } : {}) }));
  for (const v of library) voices.push({ id: v.id, name: v.name ?? v.id, ...(v.language ? { language: v.language } : {}), library: true });
  return {
    voices,
    default: list.default ?? voices[0]?.id ?? 'af_heart',
    formats: list.response_formats?.length ? list.response_formats : ['mp3', 'wav', 'opus', 'flac', 'aac'],
    builtins: data.filter((v) => !v.alias_of && (v.type ?? 'builtin') === 'builtin' && !libraryIds.has(v.id)),
    library,
    engines: list.engines?.length ? list.engines : null,
    limits: list.limits ?? null,
    languages: list.languages ?? {},
    sampleRates: list.sample_rates?.length ? list.sample_rates : [],
  };
}

/** The multipart body of a clone (the web client's `cloneForm`). */
export function cloneForm(req: z.output<typeof VoiceCreateSchema>): FormData {
  const form = new FormData();
  form.append('file', new Blob([req.audio.data as BlobPart], { type: req.audio.mime || 'application/octet-stream' }), req.audio.name);
  form.append('name', req.name);
  form.append('consent', req.consent ? 'true' : 'false');
  if (req.description) form.append('description', req.description);
  if (req.language) form.append('language', req.language);
  if (req.tags?.length) form.append('tags', req.tags.join(','));
  if (req.source) form.append('source', req.source);
  return form;
}

/** The multipart body of one voice-profile recording (`POST /v1/audio/voices/{id}/samples`; the web client's form). */
export function sampleForm(req: z.output<typeof VoiceSampleAddSchema>): FormData {
  const form = new FormData();
  form.append('file', new Blob([req.audio.data as BlobPart], { type: req.audio.mime || 'application/octet-stream' }), req.audio.name);
  form.append('kind', req.kind);
  if (req.task) form.append('task', req.task);
  if (req.expected_text) form.append('expected_text', req.expected_text);
  if (req.source) form.append('source', req.source);
  if (req.denoise) form.append('denoise', req.denoise);
  return form;
}

/** `/v1/music/{id}/mix[/render]` with the id escaped. */
export function musicMixPath(id: string, ...rest: string[]): string {
  return [`/v1/music/${encodeURIComponent(id)}/mix`, ...rest].join('/');
}

/** `/v1/audio/voices/{id}/…` with the ids escaped. */
export function voicePath(id: string, ...rest: string[]): string {
  return [`/v1/audio/voices/${encodeURIComponent(id)}`, ...rest.map((p) => encodeURIComponent(p))].join('/');
}

/** One frame of `GET /v1/jobs/{id}/events` as the Studio queue applies it (pure). */
export type JobStreamUpdate = { jobId: string; state?: string; progress?: number; message?: string; job?: JobView };
export function jobStreamUpdate(jobId: string, data: string): JobStreamUpdate | null {
  let e: unknown;
  try {
    e = JSON.parse(data);
  } catch {
    return null;
  }
  if (!e || typeof e !== 'object') return null;
  const v = e as { type?: unknown; state?: unknown; progress?: unknown; message?: unknown; job?: unknown };
  if (v.type === 'state' && typeof v.state === 'string') return { jobId, state: v.state };
  if (v.type === 'progress' && typeof v.progress === 'number') return { jobId, progress: v.progress, ...(typeof v.message === 'string' ? { message: v.message } : {}) };
  if (v.type === 'done' && v.job && typeof v.job === 'object') return { jobId, job: v.job as JobView };
  return null;
}

export interface StudioDeps {
  ctx: AppContext;
  servers: Servers;
  media: MediaService;
  window: () => BrowserWindow | null;
  /** Temporary folders of incognito mode (main/incognito.ts); a private one when not given. */
  incognito?: IncognitoArea;
  /** The sessions, to keep incognito results out of ordinary ones (`sendToSession`). */
  sessions?: () => SessionInfo[];
}

/** The Studio's incognito session while the switch is on. */
interface StudioIncognitoSession {
  id: string;
  serverId: string | null;
  since: number;
  /** Name of its temporary folder in the incognito area. */
  folderName: string;
  folder: string | null;
  files: number;
}

export class StudioService {
  /** Job event streams open now, by job id (`studio.follow`). */
  private readonly following = new Map<string, AbortController>();
  private readonly area: IncognitoArea;
  private incognito: StudioIncognitoSession | null = null;

  constructor(private readonly deps: StudioDeps) {
    this.area = deps.incognito ?? new IncognitoArea();
  }

  /* ---------------------------------------------------------- incognito */

  incognitoState(): StudioIncognito {
    const inc = this.incognito;
    return inc ? { on: true, since: inc.since, folder: inc.folder, files: inc.files } : { on: false, since: null, folder: null, files: 0 };
  }

  /**
   * Turn incognito on (a fresh incognito session id: every request carries it from now on, so the gallery lists only
   * its jobs) or off (the server deletes that session's media, the temporary folder goes). Idempotent.
   */
  async setIncognito(on: boolean): Promise<StudioIncognito> {
    if (on && !this.incognito) {
      this.follow([]);
      this.incognito = { id: newIncognitoSessionId(), serverId: this.deps.ctx.settings.value.activeServerId ?? null, since: Date.now(), folderName: `studio-${randomBytes(6).toString('hex')}`, folder: null, files: 0 };
    } else if (!on && this.incognito) {
      const inc = this.incognito;
      this.incognito = null;
      this.follow([]);
      let auth: ServerAuth | null = null;
      try {
        auth = this.deps.servers.auth(inc.serverId);
      } catch {
        auth = null;
      }
      await Promise.all([auth ? endIncognito(auth, inc.id) : Promise.resolve(false), this.area.remove(inc.folderName)]);
    } else return this.incognitoState();
    const state = this.incognitoState();
    this.deps.ctx.emit({ type: 'studio.incognito', state });
    return state;
  }

  /** The window closes or the app quits: incognito ends. */
  async dispose(): Promise<void> {
    await this.setIncognito(false);
  }

  private refuseIncognito(what: string): void {
    if (this.incognito) throw new AppError('incognito_unavailable', `${what} is turned off while the Studio is incognito: saved voices are kept on the server.`);
  }

  /**
   * Follow these running jobs over their event streams (`GET /v1/jobs/{id}/events`) and pass every state, progress
   * and the final job to the renderer as `studio.job` app events, so the queue moves live instead of being polled
   * every second. Streams of jobs no longer named are closed. Returns the ids being followed.
   */
  follow(jobIds: readonly string[]): { following: string[] } {
    const wanted = new Set(jobIds.slice(0, 32));
    for (const [id, ctl] of this.following) {
      if (!wanted.has(id)) {
        ctl.abort();
        this.following.delete(id);
      }
    }
    let auth: ServerAuth;
    try {
      auth = this.auth();
    } catch {
      return { following: [] };
    }
    for (const id of wanted) {
      if (this.following.has(id)) continue;
      const ctl = new AbortController();
      this.following.set(id, ctl);
      void this.stream(auth, id, ctl.signal).finally(() => {
        if (this.following.get(id) === ctl) this.following.delete(id);
      });
    }
    return { following: [...this.following.keys()] };
  }

  private async stream(auth: ServerAuth, jobId: string, signal: AbortSignal): Promise<void> {
    try {
      const res = await fetch(`${auth.url.replace(/\/+$/, '')}/v1/jobs/${encodeURIComponent(jobId)}/events`, {
        headers: { accept: 'text/event-stream', 'user-agent': 'moonpie-desktop', ...(auth.headers ?? {}), ...(auth.apiKey ? { authorization: `Bearer ${auth.apiKey}` } : {}) },
        signal,
        redirect: 'error',
      });
      if (!res.ok || !res.body) return;
      for await (const frame of readSse(res.body)) {
        const update = jobStreamUpdate(jobId, frame.data);
        if (update) this.deps.ctx.emit({ type: 'studio.job', ...update });
        if (update?.job) return;
      }
    } catch {
      /* the queue's slow poll is the fallback */
    }
  }

  /** The active server; while incognito, with the incognito header of the Studio's incognito session. */
  private auth(): ServerAuth {
    const auth = this.deps.servers.auth(this.deps.ctx.settings.value.activeServerId);
    return this.incognito ? incognitoAuth(auth, this.incognito.id) : auth;
  }

  /** The Studio's server as its own calls reach it (incognito header while the switch is on): dictation in its prompt boxes. */
  serverAuth(): ServerAuth {
    return this.auth();
  }

  private async bytes(path: string, fallbackName: string, timeoutMs = 120_000): Promise<MediaBytes> {
    const res = await genFetch(this.auth(), path, { timeoutMs });
    const data = new Uint8Array(await res.arrayBuffer());
    const name = nameFrom(res, fallbackName);
    const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim();
    return { mime: type && type !== 'application/octet-stream' ? type : mimeOf(name), data, name };
  }

  async create(kind: StudioCreateKind, body: Record<string, unknown>): Promise<JobCreated> {
    return genJson<JobCreated>(this.auth(), CREATE_ROUTE[kind], { json: await this.resolveRefs(body), timeoutMs: 180_000 });
  }

  /** A compare grid (`POST /v1/sweeps`): gallery references in the request are resolved as for `create`. */
  async sweepCreate(kind: SweepKind, request: Record<string, unknown>, axes: SweepAxis[]): Promise<SweepCreated> {
    return genJson<SweepCreated>(this.auth(), '/v1/sweeps', { json: { kind, request: await this.resolveRefs(request), axes }, timeoutMs: 180_000 });
  }

  sweeps(kind?: SweepKind): Promise<{ sweeps: SweepSummary[] }> {
    return genJson<{ sweeps: SweepSummary[] }>(this.auth(), `/v1/sweeps?limit=6${kind ? `&kind=${kind}` : ''}`);
  }

  sweep(id: string): Promise<SweepView> {
    return genJson<SweepView>(this.auth(), `/v1/sweeps/${encodeURIComponent(id)}`);
  }

  /** Keep `keep`, delete the other cells; with none kept the whole grid goes. */
  sweepKeep(id: string, keep: string[]): Promise<SweepTidyResult> {
    const path = `/v1/sweeps/${encodeURIComponent(id)}`;
    return keep.length ? genJson<SweepTidyResult>(this.auth(), `${path}/keep`, { json: { keep }, timeoutMs: 60_000 }) : genJson<SweepTidyResult>(this.auth(), path, { method: 'DELETE', timeoutMs: 60_000 });
  }

  /** The body with every `moonpie-job:<id>` replaced by that job's picture as a data URL. */
  private async resolveRefs(body: Record<string, unknown>): Promise<unknown> {
    const refs = jobRefs(body);
    let resolved: unknown = body;
    if (refs.size) {
      const urls = new Map<string, string>();
      for (const ref of refs) {
        const [id, frame] = ref.split('#') as [string, string | undefined];
        const job = await this.job(id);
        const which = job.kind === 'video' ? (frame === 'last' ? 'last' : 'poster') : 'result';
        const file = await this.bytes(fileRoute(id, which), `${id}.png`);
        urls.set(ref, `data:${file.mime};base64,${Buffer.from(file.data).toString('base64')}`);
      }
      resolved = replaceJobRefs(body, urls);
    }
    return resolved;
  }

  async speech(req: z.output<typeof SpeechRequestSchema>): Promise<MediaBytes & { jobId: string | null; seed: string | null }> {
    const res = await genFetch(this.auth(), '/v1/audio/speech', { json: { ...req }, timeoutMs: 180_000 });
    const data = new Uint8Array(await res.arrayBuffer());
    const name = `speech.${req.response_format ?? 'mp3'}`;
    const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim();
    return { mime: type || mimeOf(name), data, name, jobId: res.headers.get('x-moonpie-job'), seed: res.headers.get('x-moonpie-seed') };
  }

  async voices(): Promise<StudioVoices> {
    return voicesView(await genJson<Partial<VoiceList>>(this.auth(), '/v1/audio/voices'));
  }

  /** A clone from a recording, sent as multipart (field `file`) exactly as the web studio does. */
  async voiceCreate(req: z.output<typeof VoiceCreateSchema>): Promise<VoiceCreated> {
    this.refuseIncognito('Cloning a voice');
    return genJson<VoiceCreated>(this.auth(), '/v1/audio/voices', { method: 'POST', body: cloneForm(req), timeoutMs: 180_000 });
  }

  async voiceRemove(id: string): Promise<{ id: string; deleted: boolean }> {
    this.refuseIncognito('Deleting a saved voice');
    const res = await genJson<{ id?: string; deleted?: boolean }>(this.auth(), `/v1/audio/voices/${encodeURIComponent(id)}`, { method: 'DELETE' });
    return { id: res.id ?? id, deleted: res.deleted !== false };
  }

  /** `POST /v1/audio/voices/blends`: a named mix of 2 or 3 Kokoro voices, kept on the server like a clone. */
  async voiceBlend(req: z.output<typeof VoiceBlendSchema>): Promise<VoiceLibraryEntry> {
    this.refuseIncognito('Blending voices');
    return genJson<VoiceLibraryEntry>(this.auth(), '/v1/audio/voices/blends', { json: { ...req } });
  }

  /** `PATCH /v1/audio/voices/{id}`: only the fields sent change. The server checks the voice is the caller's. */
  async voiceUpdate(req: z.output<typeof VoiceUpdateSchema>): Promise<VoiceLibraryEntry> {
    this.refuseIncognito('Editing a saved voice');
    const { id, ...patch } = req;
    return genJson<VoiceLibraryEntry>(this.auth(), `/v1/audio/voices/${encodeURIComponent(id)}`, { method: 'PATCH', json: patch });
  }

  /** `GET /v1/audio/voices/{id}`: one library voice with its engine, consent, owner and source. */
  voice(id: string): Promise<VoiceLibraryEntry> {
    return genJson<VoiceLibraryEntry>(this.auth(), `/v1/audio/voices/${encodeURIComponent(id)}`);
  }

  voicePreview(id: string): Promise<MediaBytes> {
    return this.bytes(`/v1/audio/voices/${encodeURIComponent(id)}/preview`, `${id}.mp3`, 180_000);
  }

  /* ---- voice profiles: many recordings per cloned voice (checked on the server), range, voice model */

  voiceGuide(): Promise<{ steps: VoiceGuideStep[]; limits: VoiceProfileLimits }> {
    return genJson(this.auth(), '/v1/audio/voices/guide');
  }

  async voiceProfileCreate(req: z.output<typeof VoiceProfileCreateSchema>): Promise<VoiceProfile> {
    this.refuseIncognito('Making a voice profile');
    return genJson<VoiceProfile>(this.auth(), '/v1/audio/voices/profiles', { json: { ...req } });
  }

  voiceProfile(id: string): Promise<VoiceProfile> {
    return genJson<VoiceProfile>(this.auth(), voicePath(id, 'profile'));
  }

  /** One recording, as multipart. The server checks and cleans it on the voice worker first: a long timeout. */
  async voiceSampleAdd(req: z.output<typeof VoiceSampleAddSchema>): Promise<VoiceSample & { warnings: string[] }> {
    this.refuseIncognito('Adding a recording to a voice');
    return genJson<VoiceSample & { warnings: string[] }>(this.auth(), voicePath(req.id, 'samples'), { method: 'POST', body: sampleForm(req), timeoutMs: 330_000 });
  }

  async voiceSampleUpdate(req: z.output<typeof VoiceSamplePatchSchema>): Promise<VoiceSample> {
    this.refuseIncognito('Changing a voice recording');
    const { id, sample, ...patch } = req;
    return genJson<VoiceSample>(this.auth(), voicePath(id, 'samples', sample), { method: 'PATCH', json: patch, timeoutMs: 120_000 });
  }

  async voiceSampleRemove(id: string, sample: string): Promise<{ id: string; deleted: boolean }> {
    this.refuseIncognito('Deleting a voice recording');
    const res = await genJson<{ id?: string; deleted?: boolean }>(this.auth(), voicePath(id, 'samples', sample), { method: 'DELETE', timeoutMs: 120_000 });
    return { id: res.id ?? sample, deleted: res.deleted !== false };
  }

  voiceSampleAudio(id: string, sample: string): Promise<MediaBytes> {
    return this.bytes(voicePath(id, 'samples', sample, 'audio'), `${sample}.wav`);
  }

  async voiceTrain(req: z.output<typeof VoiceTrainSchema>): Promise<{ job_id: string; status: string; voice: string; model: VoiceModelInfo }> {
    this.refuseIncognito('Training a voice model');
    const { id, ...body } = req;
    return genJson(this.auth(), voicePath(id, 'train'), { json: body });
  }

  /* ---- the stem mixer of a song: settings kept with the song, "Save mix" renders a new take on the server */

  musicMix(id: string): Promise<MusicMixView> {
    return genJson<MusicMixView>(this.auth(), musicMixPath(id));
  }

  async musicMixSave(req: z.output<typeof MusicMixSaveSchema>): Promise<MusicMixView> {
    this.refuseIncognito('Saving a mix');
    return genJson<MusicMixView>(this.auth(), musicMixPath(req.id), { method: 'PUT', json: { mix: req.mix } });
  }

  async musicMixReset(id: string): Promise<MusicMixView> {
    this.refuseIncognito('Resetting a mix');
    return genJson<MusicMixView>(this.auth(), musicMixPath(id), { method: 'DELETE' });
  }

  async musicMixRender(req: z.output<typeof MusicMixRenderSchema>): Promise<JobCreated> {
    this.refuseIncognito('Saving a mix as a new take');
    const { id, ...body } = req;
    return genJson<JobCreated>(this.auth(), musicMixPath(id, 'render'), { json: body, timeoutMs: 60_000 });
  }

  async voiceModelRemove(id: string): Promise<{ id: string; deleted: boolean }> {
    this.refuseIncognito('Forgetting a voice model');
    const res = await genJson<{ id?: string; deleted?: boolean }>(this.auth(), voicePath(id, 'model'), { method: 'DELETE' });
    return { id: res.id ?? id, deleted: res.deleted !== false };
  }

  engines(): Promise<EngineList> {
    return genJson<EngineList>(this.auth(), '/v1/engines');
  }

  /** `GET /v1/music/engines`: ACE-Step and LeVo as this server has them (state, length limit, licence). */
  async musicEngines(): Promise<MusicEngineList> {
    const list = await genJson<Partial<MusicEngineList>>(this.auth(), '/v1/music/engines');
    return { engines: Array.isArray(list.engines) ? list.engines : [], default: list.default ?? null, voice_swap: list.voice_swap ?? null };
  }

  /** `POST /v1/music/lyrics`: the server's language model writes lyrics (it may first have to load: a long timeout). */
  musicLyrics(req: z.output<typeof MusicLyricsRequestSchema>): Promise<MusicLyrics> {
    return genJson<MusicLyrics>(this.auth(), '/v1/music/lyrics', { json: { ...req }, timeoutMs: 240_000 });
  }

  /** `GET /v1/jobs/{id}/translate`: the languages a finished clip or song can become, and how (docs/TRANSLATE.md). */
  translateOptions(jobId: string): Promise<TranslateOptions> {
    return genJson<TranslateOptions>(this.auth(), `/v1/jobs/${encodeURIComponent(jobId)}/translate`);
  }

  /** `POST /v1/jobs/{id}/translate/preview`: the language model translates (it may first have to load: a long timeout). */
  translatePreview({ jobId, ...body }: z.output<typeof TranslatePreviewSchema>): Promise<TranslatePreview> {
    return genJson<TranslatePreview>(this.auth(), `/v1/jobs/${encodeURIComponent(jobId)}/translate/preview`, { json: { ...body }, timeoutMs: 330_000 });
  }

  /** `POST /v1/jobs/{id}/translate`: a new clip or song in another language. */
  translate({ jobId, ...body }: z.output<typeof TranslateSchema>): Promise<JobCreated> {
    return genJson<JobCreated>(this.auth(), `/v1/jobs/${encodeURIComponent(jobId)}/translate`, { json: { ...body }, timeoutMs: 120_000 });
  }

  /** `POST /v1/music/stems`: split a song of the caller's (or an uploaded recording) into vocals and backing track. */
  musicCover(req: { job_id: string; action: 'upgrade' | 'new' }): Promise<{ cover: unknown; job: unknown }> {
    return genJson<{ cover: unknown; job: unknown }>(this.auth(), `/v1/music/${encodeURIComponent(req.job_id)}/cover`, { json: { action: req.action }, timeoutMs: 60_000 });
  }

  /** `POST /v1/images/upscale`: a bigger copy of a finished picture (Real-ESRGAN), queued like any job. */
  upscale(req: { job_id: string; scale: number }): Promise<JobCreated> {
    return genJson<JobCreated>(this.auth(), '/v1/images/upscale', { json: { image_id: req.job_id, scale: req.scale }, timeoutMs: 60_000 });
  }

  musicStems(req: z.output<typeof MusicStemsRequestSchema>): Promise<JobCreated> {
    return genJson<JobCreated>(this.auth(), '/v1/music/stems', { json: { ...req }, timeoutMs: 180_000 });
  }

  jobs(q: { kind?: string | undefined; q?: string | undefined; state?: string | undefined; favorites?: boolean | undefined; limit?: number | undefined; offset?: number | undefined; owner?: 'me' | 'all' | undefined }): Promise<JobList> {
    const p = new URLSearchParams();
    // Whose jobs: the Studio always says (an admin key that does not would keep getting everyone's, docs/API.md).
    if (q.owner) p.set('owner', q.owner);
    if (q.kind) p.set('kind', q.kind);
    if (q.q) p.set('q', q.q);
    if (q.state) p.set('state', q.state);
    if (q.favorites) p.set('favorites', '1');
    p.set('limit', String(q.limit ?? 60));
    if (q.offset) p.set('offset', String(q.offset));
    return genJson<JobList>(this.auth(), `/v1/jobs?${p.toString()}`);
  }

  job(jobId: string): Promise<JobView> {
    return genJson<JobView>(this.auth(), `/v1/jobs/${encodeURIComponent(jobId)}`);
  }

  async cancel(jobId: string): Promise<JobView | null> {
    const res = await genFetch(this.auth(), `/v1/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST', json: {} });
    try {
      return (await res.json()) as JobView;
    } catch {
      return null;
    }
  }

  favorite(jobId: string, favorite: boolean): Promise<JobView> {
    return genJson<JobView>(this.auth(), `/v1/jobs/${encodeURIComponent(jobId)}`, { method: 'PATCH', json: { favorite } });
  }

  /**
   * The image editor's save: `POST /v1/images/{id}/derive` (the server checks the image is the caller's), then, when
   * asked, the new image saved through the save dialog in that format (`/v1/images/{id}/file?format=`).
   */
  async derive(req: z.output<typeof StudioDeriveSchema>): Promise<{ job: JobView; path: string | null }> {
    const { jobId, download, ...edit } = req;
    const job = await genJson<JobView>(this.auth(), `/v1/images/${encodeURIComponent(jobId)}/derive`, { json: edit, timeoutMs: 150_000 });
    if (!download) return { job, path: null };
    const id = encodeURIComponent(job.id);
    const file = download.format === 'png'
      ? await this.bytes(fileRoute(job.id, 'result'), `${job.id}.png`)
      : await this.bytes(`/v1/images/${id}/file?format=${download.format}&quality=${download.quality}`, `${job.id}.${download.format}`);
    return { job, path: await this.saveAs(`${jobFileStem(job)}.${download.format}`, file.data) };
  }

  /** "ASCII art": `POST /v1/images/{id}/ascii`, a new library image made on the server's CPU (201, already finished). */
  ascii(req: z.output<typeof StudioAsciiSchema>): Promise<JobView> {
    const { jobId, ...body } = req;
    return genJson<JobView>(this.auth(), `/v1/images/${encodeURIComponent(jobId)}/ascii`, { json: body, timeoutMs: 150_000 });
  }

  /** A trimmed / faded copy of a finished sound or song, saved by the server as a new job (201, already finished). */
  clip(jobId: string, body: Record<string, unknown>): Promise<JobView> {
    return genJson<JobView>(this.auth(), `/v1/jobs/${encodeURIComponent(jobId)}/clip`, { method: 'POST', json: body, timeoutMs: 150_000 });
  }

  /** `POST /v1/jobs/{id}/rerun`: the same job again, its uploads reused by the server (nothing is sent but the seed). */
  async rerun(jobId: string, seed?: number | 'random'): Promise<StudioRerun> {
    try {
      return await genJson<JobCreated>(this.auth(), `/v1/jobs/${encodeURIComponent(jobId)}/rerun`, { method: 'POST', json: seed === undefined ? {} : { seed } });
    } catch (err) {
      // 409: the server cannot repeat this job as it was; 404 / 405: a server from before the route.
      if (err instanceof GenHttpError && [404, 405, 409].includes(err.status)) return { fallback: 'form', message: err.message };
      throw err;
    }
  }

  async remove(jobId: string): Promise<boolean> {
    await genFetch(this.auth(), `/v1/jobs/${encodeURIComponent(jobId)}`, { method: 'DELETE' });
    return true;
  }

  /* ---------------------------------------------- gallery bulk actions */

  /** The active server's JSON calls for main/studio-gallery.ts (an empty answer, like a 204, reads as null). */
  private galleryIo(): GalleryIo {
    const auth = this.auth();
    return {
      baseUrl: auth.url.replace(/\/+$/, ''),
      json: async <T,>(path: string, init: { method?: string; json?: unknown; timeoutMs?: number } = {}): Promise<T> => {
        const res = await genFetch(auth, path, init);
        const text = await res.text();
        return (text ? JSON.parse(text) : null) as T;
      },
    };
  }

  removeMany(jobIds: readonly string[]): Promise<BulkDeleteResult> {
    return removeMany(this.galleryIo(), jobIds);
  }

  favoriteMany(jobIds: readonly string[], favorite: boolean): Promise<BulkResult> {
    return favoriteMany(this.galleryIo(), jobIds, favorite);
  }

  rename(jobId: string, name: string): Promise<JobView> {
    return rename(this.galleryIo(), jobId, name);
  }

  musicVoice(req: MusicVoiceInput): Promise<JobCreated> {
    return musicVoice(this.galleryIo(), req);
  }

  /** Save many jobs' main files into one folder: picked once (or the test folder); incognito: its temporary folder. */
  async downloadMany(jobIds: readonly string[]): Promise<BulkDownloadResult> {
    let folder: string | null;
    let write: ((name: string, data: Uint8Array) => Promise<string>) | undefined;
    if (this.incognito) {
      const inc = this.incognito;
      inc.folder ??= await this.area.folder(inc.folderName);
      folder = inc.folder;
      write = (name, data) => this.saveIncognito(name, data);
    } else if (process.env.MOONPIE_E2E_SAVE_DIR) folder = process.env.MOONPIE_E2E_SAVE_DIR;
    else {
      const win = this.deps.window();
      const opts = { title: 'Save the selected items into…', defaultPath: app.getPath('downloads'), properties: ['openDirectory' as const, 'createDirectory' as const] };
      const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
      folder = res.canceled ? null : (res.filePaths[0] ?? null);
    }
    return downloadMany(
      jobIds,
      folder,
      async (id) => {
        const job = await this.job(id);
        if (job.state !== 'succeeded') throw new AppError('not_ready', 'It has no result.');
        const which = mainWhich(job);
        const file = await this.file(id, which);
        const named = nodePath.extname(file.name).slice(1).toLowerCase();
        const ext = which === 'glb' ? 'glb' : named && named !== 'bin' ? named : mainExt(job);
        return { name: `${jobFileStem(job)}.${ext}`, data: file.data };
      },
      write,
    );
  }

  /** "Extend this clip": the server reads the end of the clip itself, so only the choices travel. */
  videoExtend(req: { jobId: string; mode?: 'last_frame' | 'smooth' | undefined; overlap?: number | undefined; prompt?: string | undefined; seconds?: number | undefined; quality?: 'fast' | 'quality' | undefined }): Promise<JobCreated> {
    const { jobId, ...rest } = req;
    const body = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined && v !== ''));
    return genJson<JobCreated>(this.auth(), `/v1/jobs/${encodeURIComponent(jobId)}/extend`, { json: body, timeoutMs: 120_000 });
  }

  /** Join finished clips into one video on the server (ffmpeg there; it can take a minute for long runs). */
  videoJoin(req: { jobIds: string[]; trimOverlap?: boolean | undefined; name?: string | undefined }): Promise<JobView> {
    if (this.incognito) throw new AppError('incognito_unavailable', 'Joining clips is turned off while the Studio is incognito: the joined video is kept on the server.');
    return genJson<JobView>(this.auth(), '/v1/videos/join', { json: { ids: req.jobIds, ...(req.trimOverlap === undefined ? {} : { trim_overlap: req.trimOverlap }), ...(req.name ? { name: req.name } : {}) }, timeoutMs: 330_000 });
  }

  /** Many jobs at once; a server that predates the bulk route gets one DELETE per job. */
  async bulkRemove(jobIds: string[], cancelActive = false): Promise<BulkRemoveResult> {
    try {
      const res = await genJson<{ deleted?: string[]; busy?: string[]; not_found?: string[]; freed_bytes?: number }>(this.auth(), '/v1/jobs/bulk-delete', { method: 'POST', json: { ids: jobIds, ...(cancelActive ? { cancel_active: true } : {}) } });
      return { deleted: res.deleted ?? [], busy: res.busy ?? [], notFound: res.not_found ?? [], freedBytes: res.freed_bytes ?? 0 };
    } catch (err) {
      if (!(err instanceof GenHttpError) || (err.status !== 404 && err.status !== 405)) throw err;
    }
    const out: BulkRemoveResult = { deleted: [], busy: [], notFound: [], freedBytes: 0 };
    for (const id of jobIds) {
      try {
        if (cancelActive) await this.cancel(id).catch(() => null);
        await this.remove(id);
        out.deleted.push(id);
      } catch (err) {
        if (err instanceof GenHttpError && err.status === 409) out.busy.push(id);
        else if (err instanceof GenHttpError && err.status === 404) out.notFound.push(id);
        else throw err;
      }
    }
    return out;
  }

  async bulkFavorite(jobIds: string[], favorite: boolean): Promise<{ updated: string[] }> {
    try {
      const res = await genJson<{ updated?: string[] }>(this.auth(), '/v1/jobs/bulk-update', { method: 'POST', json: { ids: jobIds, favorite } });
      return { updated: res.updated ?? [] };
    } catch (err) {
      if (!(err instanceof GenHttpError) || (err.status !== 404 && err.status !== 405)) throw err;
    }
    const updated: string[] = [];
    for (const id of jobIds) {
      await this.favorite(id, favorite);
      updated.push(id);
    }
    return { updated };
  }

  file(jobId: string, which: JobFileWhich, name?: string): Promise<MediaBytes> {
    return this.bytes(fileRoute(jobId, which, name), name ?? `${jobId}.bin`);
  }

  /** A 3D export: the file at once, or an export to poll until it is ready (at most three minutes). */
  async export(jobId: string, format: string): Promise<MediaBytes> {
    const res = await genFetch(this.auth(), `/v1/jobs/${encodeURIComponent(jobId)}/export/${encodeURIComponent(format)}`, { method: 'POST', json: {}, timeoutMs: 120_000 });
    if (res.status !== 202) {
      const data = new Uint8Array(await res.arrayBuffer());
      const name = nameFrom(res, `${jobId}.${format}`);
      return { mime: mimeOf(name), data, name };
    }
    const ticket = (await res.json()) as { id: string };
    const deadline = Date.now() + 180_000;
    for (;;) {
      await new Promise((r) => setTimeout(r, 1500));
      const st = await genJson<{ status: string; error?: string; download_url?: string | null }>(this.auth(), `/v1/exports/${encodeURIComponent(ticket.id)}`);
      if (st.status === 'succeeded') return this.bytes(`/v1/exports/${encodeURIComponent(ticket.id)}/download`, `${jobId}.${format}`);
      if (st.status === 'failed') throw new AppError('export_failed', st.error ?? 'The export failed.');
      if (Date.now() > deadline) throw new AppError('timeout', 'The export is taking too long; try again later.');
    }
  }

  /** Save bytes through the save dialog (or the test folder). Null when the user cancelled. */
  private async saveAs(name: string, data: Uint8Array): Promise<string | null> {
    // Incognito: never into Downloads or a folder that outlives it, only into the Studio's temporary folder.
    if (this.incognito) return this.saveIncognito(name, data);
    const e2e = process.env.MOONPIE_E2E_SAVE_DIR;
    let target: string | null = null;
    if (e2e) target = nodePath.join(e2e, name);
    else {
      const win = this.deps.window();
      const opts = { defaultPath: nodePath.join(app.getPath('downloads'), name) };
      const res = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
      if (res.canceled || !res.filePath) return null;
      target = res.filePath;
    }
    await fs.mkdir(nodePath.dirname(target), { recursive: true });
    await fs.writeFile(target, data, { mode: 0o644 });
    return target;
  }

  /** Write a file into the incognito Studio's temporary folder under a name not taken yet. */
  private async saveIncognito(name: string, data: Uint8Array): Promise<string> {
    const inc = this.incognito!;
    inc.folder ??= await this.area.folder(inc.folderName);
    const ext = nodePath.extname(name);
    const stem = nodePath.basename(name, ext).replace(/[^\w.-]+/g, '_') || 'file';
    for (let n = 1; n < 1000; n++) {
      const target = nodePath.join(inc.folder, `${stem}${n > 1 ? `-${n}` : ''}${ext}`);
      try {
        await fs.writeFile(target, data, { flag: 'wx', mode: 0o600 });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw err;
      }
      inc.files++;
      this.deps.ctx.emit({ type: 'studio.incognito', state: this.incognitoState() });
      return target;
    }
    throw new AppError('exists', 'Too many files with that name.');
  }

  async download(jobId: string, which?: JobFileWhich, format?: string, name?: string): Promise<{ path: string | null }> {
    const job = await this.job(jobId);
    if (which === 'file') {
      // One named file of the job (a song's separate vocals or backing track): saved as `<stem>-<file name>`.
      if (!name) throw new AppError('invalid_request', 'Which file?');
      const file = await this.file(jobId, 'file', name);
      return { path: await this.saveAs(`${jobFileStem(job)}-${name}`, file.data) };
    }
    const file = format ? await this.export(jobId, format) : await this.file(jobId, which ?? mainWhich(job));
    const named = nodePath.extname(file.name).slice(1).toLowerCase();
    const ext = format ? exportFileExt(format, named) : which === 'glb' || (!which && job.kind === '3d') ? 'glb' : named && named !== 'bin' ? named : mainExt(job);
    return { path: await this.saveAs(`${jobFileStem(job)}.${ext}`, file.data) };
  }

  async sendToSession(jobId: string, sessionId: string): Promise<{ path: string; absPath: string }> {
    // An incognito result may go only to an incognito session (an ordinary one would keep it).
    if (this.incognito && !this.deps.sessions?.().find((s) => s.id === sessionId)?.incognito) {
      throw new AppError('incognito_unavailable', 'While the Studio is incognito, its results can be sent only to an incognito session.');
    }
    const job = await this.job(jobId);
    if (job.state !== 'succeeded') throw new AppError('not_ready', 'That job has no result yet.');
    const which = mainWhich(job);
    const file = await this.file(jobId, which);
    const named = nodePath.extname(file.name).slice(1).toLowerCase();
    const ext = which === 'glb' ? 'glb' : named && named !== 'bin' ? named : mainExt(job);
    return this.deps.media.writeToSession(sessionId, `media/${mediaDirOf(job.kind)}`, jobFileStem(job), ext, file.data);
  }

  async avatar(action: 'state' | 'on' | 'off'): Promise<AvatarState | null> {
    if (action !== 'state') await genFetch(this.auth(), '/v1/avatars/power', { json: { on: action === 'on' } });
    return genJson<AvatarState>(this.auth(), '/v1/avatars/state');
  }

  /** One decision on the active server (`POST /v1/decisions`, OpenJev): about a tenth of a second. */
  async decide(req: { state: string; questions: Record<string, Record<string, unknown>> }): Promise<StudioDecision> {
    const started = performance.now();
    const res = await genFetch(this.auth(), '/v1/decisions', { json: req, timeoutMs: 60_000 });
    const body = (await res.json()) as DecisionsResponse;
    return { body, serverMs: Number(res.headers.get('x-moonpie-decisions-ms')) || null, ms: performance.now() - started };
  }

  async decisionsStatus(fresh = false): Promise<StudioDecisionsStatus> {
    const auth = this.auth();
    const status = await genJson<DecisionsStatus>(auth, `/v1/decisions/status${fresh ? '?fresh=1' : ''}`, { timeoutMs: 10_000 });
    return { ...status, baseUrl: auth.url.replace(/\/+$/, '') };
  }

  handlers(): Pick<Handlers, Extract<MediaChannel, `studio.${string}`>> {
    return {
      'studio.create': ({ kind, body }) => this.create(kind, body),
      'studio.speech': (req) => this.speech(req),
      'studio.voices': () => this.voices(),
      'studio.voiceCreate': (req) => this.voiceCreate(req),
      'studio.voiceRemove': ({ id }) => this.voiceRemove(id),
      'studio.voicePreview': ({ id }) => this.voicePreview(id),
      'studio.voiceBlend': (req) => this.voiceBlend(req),
      'studio.voiceUpdate': (req) => this.voiceUpdate(req),
      'studio.voice': ({ id }) => this.voice(id),
      'studio.voiceGuide': () => this.voiceGuide(),
      'studio.voiceProfileCreate': (req) => this.voiceProfileCreate(req),
      'studio.voiceProfile': ({ id }) => this.voiceProfile(id),
      'studio.voiceSampleAdd': (req) => this.voiceSampleAdd(req),
      'studio.voiceSampleUpdate': (req) => this.voiceSampleUpdate(req),
      'studio.voiceSampleRemove': ({ id, sample }) => this.voiceSampleRemove(id, sample),
      'studio.voiceSampleAudio': ({ id, sample }) => this.voiceSampleAudio(id, sample),
      'studio.voiceTrain': (req) => this.voiceTrain(req),
      'studio.voiceModelRemove': ({ id }) => this.voiceModelRemove(id),
      'studio.musicMix': ({ id }) => this.musicMix(id),
      'studio.musicMixSave': (req) => this.musicMixSave(req),
      'studio.musicMixReset': ({ id }) => this.musicMixReset(id),
      'studio.musicMixRender': (req) => this.musicMixRender(req),
      'studio.engines': () => this.engines(),
      'studio.musicEngines': () => this.musicEngines(),
      'studio.musicLyrics': (req) => this.musicLyrics(req),
      'studio.musicStems': (req) => this.musicStems(req),
      'studio.upscale': (req) => this.upscale(req),
      'studio.translateOptions': ({ jobId }) => this.translateOptions(jobId),
      'studio.translatePreview': (req) => this.translatePreview(req),
      'studio.translate': (req) => this.translate(req),
      'studio.musicCover': (req) => this.musicCover(req),
      'studio.jobs': (q) => this.jobs(q),
      'studio.job': ({ jobId }) => this.job(jobId),
      'studio.follow': ({ jobIds }) => this.follow(jobIds),
      'studio.cancel': ({ jobId }) => this.cancel(jobId),
      'studio.favorite': ({ jobId, favorite }) => this.favorite(jobId, favorite),
      'studio.remove': ({ jobId }) => this.remove(jobId),
      'studio.removeMany': ({ jobIds }) => this.removeMany(jobIds),
      'studio.favoriteMany': ({ jobIds, favorite }) => this.favoriteMany(jobIds, favorite),
      'studio.downloadMany': ({ jobIds }) => this.downloadMany(jobIds),
      'studio.rename': ({ jobId, name }) => this.rename(jobId, name),
      'studio.musicVoice': (req) => this.musicVoice(req),
      'studio.derive': (req) => this.derive(req),
      'studio.ascii': (req) => this.ascii(req),
      'studio.clip': ({ jobId, ...body }) => this.clip(jobId, body),
      'studio.videoExtend': (req) => this.videoExtend(req),
      'studio.videoJoin': (req) => this.videoJoin(req),
      'studio.rerun': ({ jobId, seed }) => this.rerun(jobId, seed),
      'studio.bulkRemove': ({ jobIds, cancelActive }) => this.bulkRemove(jobIds, cancelActive ?? false),
      'studio.bulkFavorite': ({ jobIds, favorite }) => this.bulkFavorite(jobIds, favorite),
      'studio.file': ({ jobId, which, name }) => this.file(jobId, which, name),
      'studio.download': ({ jobId, which, format, name }) => this.download(jobId, which, format, name),
      'studio.sendToSession': ({ jobId, sessionId }) => this.sendToSession(jobId, sessionId),
      'studio.avatar': ({ action }) => this.avatar(action),
      'studio.decide': (req) => this.decide(req),
      'studio.decisionsStatus': (req) => this.decisionsStatus(req?.fresh ?? false),
      'studio.sweepCreate': ({ kind, request, axes }) => this.sweepCreate(kind, request, axes),
      'studio.sweeps': ({ kind }) => this.sweeps(kind),
      'studio.sweep': ({ id }) => this.sweep(id),
      'studio.sweepKeep': ({ id, keep }) => this.sweepKeep(id, keep),
      'studio.stopWaiting': () => ({ stopped: stopModelLoadingWaits() }),
      'studio.incognito': (req) => (req?.on === undefined ? this.incognitoState() : this.setIncognito(req.on)),
    };
  }
}
