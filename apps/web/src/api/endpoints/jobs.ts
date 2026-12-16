/**
 * Generator jobs (`/v1/jobs*`), the create routes of each studio (`/v1/images/*`, `/v1/assets`, `/v1/sounds`,
 * `/v1/videos`, `/v1/audio/speech`) and the avatar's small state surface (`/v1/avatars/*`). Request bodies are the
 * fields the server's `generators/kinds.ts` reads; answers are the shapes of `generators/api.ts`.
 *
 * Every path starts with `/v1/`, so `configureTransport({ prefix })` moves the whole module under `/api/studio` for
 * the focused studio entry.
 */
import type { CapabilitiesResponse } from '@moonpie/shared';
import type { JobCallbackRedeliver, OwnerView, TranslateOptions, TranslatePreview, TranslateRequest, MusicMix, MusicMixView, CoverRequest, SongCover } from '@moonpie/shared';
import type {
  AssetRequest, CutoutRequest, UpscaleRequest, AsciiRequest, EngineList, ImageLibrary, ImageRequest, JobCreated, JobDeleted, JobKind, JobList,
  JobPatch, JobState, JobStreamEvent, JobView, MusicEditRequest, MusicEngineList, MusicLyrics, MusicLyricsRequest, MusicRequest, MusicStemsRequest, MusicVoiceRequest, SoundPeaks, SoundRequest, SpeechRequest, StudioInfo, VideoRequest, NarrationRequest, SpeechStreamEvent,
} from '@moonpie/shared';
import { parseSSE } from '../sse';
import { buildUrl, requestRaw } from '../http';
import { ROUTES, del, get, patch, path, post, put, sig, sseStream } from './core';
import { avatar } from './avatar';
import { voices } from './voices';
import { videoExtend } from './video-extend';
import { musicStemsUploadForm, musicVoiceUploadForm, type MusicVoiceUpload } from './music-upload';
import type { CallOptions } from './core';

export interface MusicCoverDraft {
  cover_job_id: string;
  state: JobState;
  prompt: string;
  prompt_by: 'llm' | 'template' | null;
  url: string | null;
  status_url: string;
}

export interface MusicCoverAnswer {
  cover: SongCover;
  songs: { id: string; cover: SongCover | null }[];
  job: JobView | null;
}

export interface MusicAlbum {
  id: string;
  title: string;
  artist: string;
  overlay: boolean;
  songs: { id: string; name: string | null }[];
  cover_url: string | null;
  thumb_url: string | null;
}

export interface JobsQuery {
  /** One kind or several, comma separated. */
  kind?: JobKind | string;
  state?: JobState;
  q?: string;
  /** 1 to 200; the server's default is 60. */
  limit?: number;
  offset?: number;
  /** Whose jobs (docs/API.md): `me`, or for the owner and admins `all`. A session that names neither gets `me`. */
  owner?: OwnerView;
}

/** `POST /v1/jobs/{id}/rerun`: what may change on the way (everything else is the job's own). */
export interface RerunRequest {
  seed?: number | 'random';
  prompt?: string;
  name?: string | null;
}

export interface ImagesQuery {
  q?: string;
  favorites?: boolean;
  limit?: number;
  offset?: number;
}

/** `POST /v1/images/{id}/derive`. Leave out what does not change. */
export interface ImageDeriveRequest {
  crop?: [number, number, number, number] | null;
  rotate?: number;
  flip_x?: boolean;
  flip_y?: boolean;
  width?: number | null;
  height?: number | null;
  name?: string | null;
}

export type ImageFormat = 'png' | 'jpg' | 'webp';
export type SoundFormat = 'wav' | 'flac' | 'mp3' | 'ogg';

/**
 * `POST /v1/jobs/{id}/clip` of a finished sound or song: a new library item of the same kind. `keep` keeps
 * `start..end`, `remove` cuts it out. Fades are seconds (0 to 10), the gain is dB (-30 to 30, applied before the fades).
 */
export interface SoundClipRequest {
  start: number;
  end: number;
  mode?: 'keep' | 'remove';
  fade_in?: number;
  fade_out?: number;
  gain_db?: number;
  /** At most 80 characters; default: the source's name + " (cut)" or " (chopped)". */
  name?: string;
}

export const jobs = {
  list: (q?: JobsQuery, o?: CallOptions) => get<JobList>(ROUTES.jobs, o, { ...q }),
  get: (id: string, o?: CallOptions) => get<JobView>(path(ROUTES.job, { id }), o),
  /** Rename or favourite. */
  update: (id: string, body: JobPatch) => patch<JobView>(path(ROUTES.job, { id }), body),
  /** SSE `state`, `progress`, then one `done` with the final job; the stream ends there. */
  async *events(id: string, o?: CallOptions): AsyncGenerator<JobStreamEvent, void, void> {
    for await (const msg of sseStream<JobStreamEvent>(path(ROUTES.jobEvents, { id }), o)) yield msg.data;
  },
  cancel: (id: string, o?: CallOptions) => post<JobView>(path(ROUTES.jobCancel, { id }), {}, o),
  /**
   * The same job again with its stored inputs (no re-upload). `seed` ("random" for a new one), `prompt` and `name`
   * are optional changes. 409 (voice, avatar, inputs gone) or 404 (an older server): fill the form instead.
   */
  rerun: (id: string, body: RerunRequest = {}, o?: CallOptions) => post<JobCreated>(path('/v1/jobs/:id/rerun', { id }), body, o),
  /** Send the job's webhook (`callback_url`) again from the first attempt (409 without one, or before the job finished). */
  redeliverCallback: (id: string) => post<JobCallbackRedeliver>(`${path(ROUTES.job, { id })}/callback/redeliver`, {}),
  /** Only finished jobs can be deleted (409 while one is queued or running: cancel it first). */
  remove: (id: string) => del<JobDeleted>(path(ROUTES.job, { id })),
  /** The image library: images and cutouts, newest first; `favorites` keeps the starred ones. */
  images: (q?: ImagesQuery, o?: CallOptions) => get<ImageLibrary>(ROUTES.images, o, { ...q, favorites: q?.favorites ? 1 : undefined }),
  /** URLs of the result routes. Fetch them with `jobs.blob` (they need the session cookie or the API key). */
  urls: {
    result: (id: string) => path(ROUTES.jobResult, { id }),
    file: (id: string, name: string) => `${path(ROUTES.job, { id })}/files/${name.split('/').map(encodeURIComponent).join('/')}`,
    imageThumb: (id: string) => path(ROUTES.imageThumb, { id }),
    imageFile: (id: string, q?: { format?: ImageFormat; width?: number; height?: number; quality?: number }) => buildUrl(path(ROUTES.imageFile, { id }), { ...q }),
    glb: (id: string) => path(ROUTES.jobGlb, { id }),
    geometry: (id: string) => path(ROUTES.jobGeometry, { id }),
    assetThumb: (id: string) => path(ROUTES.jobThumb, { id }),
    audio: (id: string, format?: SoundFormat) => buildUrl(path(ROUTES.jobAudio, { id }), { format }),
    video: (id: string) => path(ROUTES.jobVideo, { id }),
    poster: (id: string) => path(ROUTES.jobPoster, { id }),
    lastFrame: (id: string) => path(ROUTES.jobLastFrame, { id }),
  },
  peaks: (id: string, points = 600, o?: CallOptions) => get<SoundPeaks>(path(ROUTES.jobPeaks, { id }), o, { points }),
  /** Save a trimmed / faded copy of a finished sound or song as a new job (answers 201 with the finished job). */
  clip: (id: string, body: SoundClipRequest, o?: CallOptions) => post<JobView>(path(ROUTES.jobClip, { id }), body, o),
  /** Fetch a result file as a Blob (works with the session cookie, with an API key and in mock mode). */
  async blob(url: string, o?: CallOptions): Promise<Blob> {
    const res = await requestRaw('GET', url, { ...sig(o), headers: { Accept: '*/*' } });
    return res.blob();
  },
  /** Store the viewer's snapshot as the thumbnail of a 3D job (raw image body, at most 400 000 bytes). */
  async putAssetThumb(id: string, image: Blob): Promise<void> {
    await requestRaw('PUT', path(ROUTES.jobThumb, { id }), { body: image, headers: { 'Content-Type': image.type || 'image/jpeg' } });
  },
};

export const studio = {
  image: (body: ImageRequest, o?: CallOptions) => post<JobCreated>(ROUTES.imageGenerations, body, o),
  /** Background removal of an uploaded picture (`image`: base64 or a data URL) or of a library image (`image_id`). */
  cutout: (body: CutoutRequest, o?: CallOptions) => post<JobCreated>(ROUTES.imageCutout, body, o),
  /** A bigger copy of a finished image (2x to 8x, up to 8192 px), queued like any job. */
  upscale: (body: UpscaleRequest, o?: CallOptions) => post<JobCreated>(ROUTES.imageUpscale, body, o),
  /**
   * A 3D model from a library image: the server removes the background first (unless told not to, or the image is
   * already a cutout) and hands its own file to the 3D engine. Answers 202 once the 3D job is queued, which can take
   * as long as the background removal does. Needs the `3d` scope as well as `images`.
   */
  /** `engine`: a `GET /v1/engines` id (servers that predate it ignore it and use the default engine). */
  imageTo3d: (id: string, body: { resolution?: string; seed?: number; name?: string; remove_background?: boolean; engine?: string }, o?: CallOptions) =>
    post<{ job_id: string; cutout_id: string | null; studio_url: string | null }>(path(ROUTES.imageTo3d, { id }), body, o),
  /**
   * A new library image from an existing one: crop (x, y, width, height in source pixels), then rotate clockwise
   * (a multiple of 90), flip, resize (16 to 8192 px). CPU only; answers 201 with the finished new image. The name
   * defaults to "<source name> (edited)". Needs the `images` scope.
   */
  imageDerive: (id: string, body: ImageDeriveRequest, o?: CallOptions) => post<JobView>(path(ROUTES.imageDerive, { id }), body, o),
  /** A new library image: the picture redrawn as photorealistic ASCII art (CPU, answers 201 when done). */
  imageAscii: (id: string, body: AsciiRequest, o?: CallOptions) => post<JobView>(path(ROUTES.imageAscii, { id }), body, o),
  asset3d: (body: AssetRequest, o?: CallOptions) => post<JobCreated>(ROUTES.assets, body, o),
  engines: (o?: CallOptions) => get<EngineList>(ROUTES.engines, o),
  /** `GET /v1/capabilities`: installed generators and their engines (the Image Studio's model picker). */
  capabilities: (o?: CallOptions) => get<CapabilitiesResponse>('/v1/capabilities', o),
  sound: (body: SoundRequest, o?: CallOptions) => post<JobCreated>(ROUTES.sounds, body, o),
  video: (body: VideoRequest, o?: CallOptions) => post<JobCreated>(ROUTES.videos, body, o),
  music: (body: MusicRequest, o?: CallOptions) => post<JobCreated>(ROUTES.music, body, o),
  /** The server's language model writes lyrics (needs the `llm` scope as well as `sound`). */
  musicLyrics: (body: MusicLyricsRequest, o?: CallOptions) => post<MusicLyrics>(ROUTES.musicLyrics, body, o),
  /** A finished song sung again in a cloned voice of the caller's voice library. */
  musicVoice: (body: MusicVoiceRequest, o?: CallOptions) => post<JobCreated>(ROUTES.musicVoice, body, o),
  /** Split a finished song (`job_id`) or an uploaded recording (`audio`) into vocals and backing track. */
  /** A finished song (`job_id`), or an uploaded file (`file`, sent as multipart; `audio` as a data: URL still works). */
  musicStems: (body: MusicStemsRequest | { file: Blob; filename?: string; quality?: 'fast' | 'high' }, o?: CallOptions) =>
    post<JobCreated>(ROUTES.musicStems, 'file' in body ? musicStemsUploadForm(body) : body, o),
  /** The stem mixer of a song: its stems, saved settings and rendered takes; save, reset, render a new take. */
  musicMix: {
    get: (id: string, o?: CallOptions) => get<MusicMixView>(path(ROUTES.musicMix, { id }), o),
    save: (id: string, mix: MusicMix, o?: CallOptions) => put<MusicMixView>(path(ROUTES.musicMix, { id }), { mix }, o),
    reset: (id: string, o?: CallOptions) => del<MusicMixView>(path(ROUTES.musicMix, { id }), o),
    render: (id: string, body: { mix?: MusicMix; name?: string } = {}, o?: CallOptions) => post<JobCreated>(path(ROUTES.musicMixRender, { id }), body, o),
  },
  /** Repaint, cover or extend a finished song of the caller's (ACE-Step). */
  musicEdit: (body: MusicEditRequest, o?: CallOptions) => post<JobCreated>(ROUTES.musicEdit, body, o),
  /** A song you upload (WAV, FLAC, MP3 or OGG, up to 10 min) sung in a cloned voice of your library (multipart). */
  musicVoiceUpload: (input: MusicVoiceUpload, o?: CallOptions) => post<JobCreated>(ROUTES.musicVoice, musicVoiceUploadForm(input), o),
  musicEngines: (o?: CallOptions) => get<MusicEngineList>(ROUTES.musicEngines, o),
  /** What a finished speech clip or song can be translated into (docs/TRANSLATE.md). */
  translateOptions: (id: string, o?: CallOptions) => get<TranslateOptions>(path(ROUTES.jobTranslate, { id }), o),
  /** The translation to read and edit first; nothing is made (the language model may have to load: long timeout). */
  translatePreview: (id: string, body: Pick<TranslateRequest, 'language' | 'engine' | 'mode'>, o?: CallOptions) => post<TranslatePreview>(path(ROUTES.jobTranslatePreview, { id }), body, o),
  /** A new clip or song in another language, linked to the original by `parent_id`. */
  translate: (id: string, body: TranslateRequest, o?: CallOptions) => post<JobCreated>(path(ROUTES.jobTranslate, { id }), body, o),
  /** A draft cover from the form's title, style and lyrics, before the song exists (docs/MUSIC.md "Cover art"). */
  musicCoverDraft: (body: { title?: string; style?: string; lyrics?: string; quality?: string }, o?: CallOptions) => post<MusicCoverDraft>(ROUTES.musicCovers, body, o),
  musicCoverDraftStatus: (id: string, o?: CallOptions) => get<MusicCoverDraft>(path(ROUTES.musicCoverDraft, { id }), o),
  musicCoverVersions: (id: string, o?: CallOptions) => get<SongCover>(path(ROUTES.musicCoverVersions, { id }), o),
  /** Upgrade, new, modify, draft, upload or select a song's cover. */
  musicCoverAction: (id: string, body: CoverRequest, o?: CallOptions) => post<MusicCoverAnswer>(path(ROUTES.musicCover, { id }), body, o),
  musicAlbums: (o?: CallOptions) => get<{ albums: MusicAlbum[] }>(ROUTES.musicAlbums, o),
  musicAlbumCreate: (body: { title: string; artist?: string; song_ids: string[]; overlay?: boolean; cover_from?: string; paint?: boolean }, o?: CallOptions) => post<MusicAlbum>(ROUTES.musicAlbums, body, o),
  musicAlbumUpdate: (album: string, body: { title?: string; artist?: string; overlay?: boolean; add?: string[]; remove?: string[] }, o?: CallOptions) => patch<MusicAlbum>(path(ROUTES.musicAlbum, { album }), body, o),
  musicAlbumDelete: (album: string, o?: CallOptions) => del<{ id: string; deleted: boolean }>(path(ROUTES.musicAlbum, { album }), o),
  musicAlbumCover: (album: string, body: CoverRequest, o?: CallOptions) => post<MusicCoverAnswer>(path(ROUTES.musicAlbumCover, { album }), body, o),
  /** The OpenAI call: answers with the audio itself, not a job. `jobId` is the job the server kept for it. */
  async speech(body: SpeechRequest, o?: CallOptions): Promise<{ audio: Blob; jobId: string | null; seed: number | null }> {
    const res = await requestRaw('POST', ROUTES.audioSpeech, { ...sig(o), body, dialect: 'openai', headers: { Accept: '*/*' } });
    const seed = res.headers.get('X-MoonPie-Seed');
    return { audio: await res.blob(), jobId: res.headers.get('X-MoonPie-Job'), seed: seed !== null && seed !== '' && Number.isFinite(Number(seed)) ? Number(seed) : null };
  },
  /**
   * Speech to text (`POST /v1/audio/transcriptions`, OpenAI multipart) on the voice worker. The server keeps neither
   * the recording nor the text. `language`: a Whisper code (`en`); left out, the language is detected.
   */
  async transcribe(audio: Blob, opts: { language?: string; filename?: string } = {}, o?: CallOptions): Promise<{ text: string }> {
    const form = new FormData();
    form.append('file', audio, opts.filename ?? 'dictation.webm');
    form.append('response_format', 'json');
    if (opts.language) form.append('language', opts.language);
    const res = await requestRaw('POST', ROUTES.audioTranscriptions, { ...sig(o), body: form, dialect: 'openai' });
    const answer = (await res.json()) as { text?: unknown };
    return { text: typeof answer.text === 'string' ? answer.text : '' };
  },
  /**
   * The same call with `stream_format: "sse"`: the audio events as the parts are spoken (`speech.audio.delta`, then
   * `speech.audio.done` with the job id). Ask for `response_format: "pcm"` to play them as they come.
   */
  async *speechStream(body: SpeechRequest, o?: CallOptions): AsyncGenerator<SpeechStreamEvent, void, void> {
    const res = await requestRaw('POST', ROUTES.audioSpeech, { ...sig(o), body: { ...body, stream_format: 'sse' }, dialect: 'openai', headers: { Accept: 'text/event-stream' } });
    if (!res.body) return;
    for await (const msg of parseSSE(res.body, o?.signal)) {
      if (msg.comment !== null || !msg.data) continue;
      yield JSON.parse(msg.data) as SpeechStreamEvent;
    }
  },
  /** A long text, or a script where lines switch voices, as one background job (`POST /v1/audio/narrations`). */
  narration: (body: NarrationRequest, o?: CallOptions) => post<JobCreated>('/v1/audio/narrations', body, o),
  /** `GET /api/studio/info` of a `studio:<kind>` listener (public; not under the transport prefix). */
  info: (o?: CallOptions) => get<StudioInfo>('/api/studio/info', o),
  avatar,
  /** The voice library under `/v1/audio/voices` (clones and blends, shared with the avatar). */
  voices,
  /** Extend a video clip and join clips into one video. */
  videoExtend,
};

