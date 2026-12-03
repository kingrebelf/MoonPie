import { createHash, randomInt } from 'node:crypto';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  COVER_ACTIONS, COVER_DRAFT_QUALITIES, COVER_LIMITS, COVER_QUALITY_SETTINGS, COVER_UPGRADE_QUALITIES,
  type CoverAction, type CoverQuality, type CoverRole, type CoverVersion, type SongAlbum, type SongCover,
} from '@moonpie/shared';
import { principalAllows, type Principal } from '../auth/principal.js';
import { ApiError } from '../http/errors.js';
import type { RouteContext, RouteDef } from '../http/registry.js';
import { API_PROFILES } from '../http/registry.js';
import { errorMessage, isRecord, nowS } from '../util/misc.js';
import { randomId } from '../util/crypto.js';
import type { Api } from './api.js';
import { safeStem, sendFile } from './files.js';
import { PREPARED_RESULT, type JobRecord } from './jobs.js';
import type { Caller } from './kinds.js';
import { ffmpeg, fileHead } from './media.js';
import { bodyObject, decodeBlob, ffmpegInputFormat } from './uploads.js';

/**
 * Cover art for songs (docs/MUSIC.md "Cover art").
 *
 * A cover is a hidden `image` job of the image model (FLUX.2 Klein 4B) that lists the songs it belongs to in
 * `meta.cover_of`; each song keeps its versions in `meta.cover` ({ current, versions[] }) and, when it is part of an
 * album, the album in `meta.album`. No table of its own: deleting a song deletes the covers only it used.
 *
 * - Draft: as soon as a song is requested (or the form asks, `POST /v1/music/covers`), at batch priority and draft
 *   quality. Its prompt is written by the language model from the title, style and lyrics (the `cover_prompt`
 *   preparer, before the job queues), or by a template when the model is slow, busy or not the caller's to use.
 * - Upgrade: the same picture as the reference of a larger, longer pass (FLUX.2 reference editing keeps the layout).
 * - New: a fresh seed and prompt. Modify: the picture as reference plus an instruction. Upload: the caller's file.
 * - Album: songs grouped under one title and artist share a cover, optionally with that text drawn on it (ffmpeg).
 */

export const COVER_MODEL = 'image';
export const COVER_PREPARER = 'cover_prompt';
const MIB = 1024 * 1024;
/** Cover jobs one account may have waiting or painting at once (form drafts and changes; song drafts are not counted). */
export const COVERS_IN_FLIGHT = 6;
const unprocessable = (message: string): ApiError => new ApiError(422, 'invalid_request', message);

// ---- prompts (pure) -------------------------------------------------------------------------------------------

export interface CoverSource {
  title: string;
  style: string;
  lyrics: string;
  /** An album cover: the songs' titles stand in for lyrics. */
  album?: boolean;
}

/** Art directions a draft picks from by its seed, so two songs with similar words still look different. */
export const ART_STYLES = [
  'bold graphic illustration with flat colour shapes',
  'grainy 35mm film photograph',
  'textured oil painting',
  'risograph print with two inks',
  'surreal photo collage',
  'clean vector art with strong geometry',
  'moody cinematic still',
  'watercolour wash with ink lines',
  'retro screen print poster',
  'dreamy double exposure photograph',
  'minimal abstract composition',
  'hand-drawn linocut',
] as const;

const MOODS: [RegExp, string][] = [
  [/synth|retro ?wave|80s|vaporwave/i, 'neon retro-futurist glow, magenta and cyan'],
  [/outlaw|dark|gothic|doom|sinister|moody/i, 'moody shadows, low-key lighting'],
  [/country|americana|western|bluegrass/i, 'dusty open road, warm sunset light'],
  [/folk|acoustic|singer-songwriter/i, 'warm natural light, earthy tones'],
  [/metal|hardcore|punk/i, 'dramatic, fiery, high contrast'],
  [/rock|grunge|garage/i, 'gritty texture, high contrast'],
  [/soul|r&b|rnb|jazz|blues/i, 'warm velvet tones, smoky atmosphere'],
  [/hip ?hop|rap|trap|drill/i, 'urban night, bold colours'],
  [/ambient|chill|lo-?fi|dream/i, 'soft dreamy haze, pastel light'],
  [/edm|house|techno|dance|disco/i, 'pulsing lights, saturated colour'],
  [/classical|orchestral|cinematic|epic/i, 'grand, sweeping, golden light'],
  [/pop|upbeat|happy|summer|sunny/i, 'vibrant, sunny, bright colours'],
  [/sad|ballad|melanchol|lonely|heartbreak/i, 'melancholic, cool blue tones'],
];

const STOP = new Set(('the a an and or but if then so of to in on at by for with from up down out over under into onto about this that these those ' +
  'i me my mine you your yours he him his she her hers it its we us our they them their is are was were be been being am ' +
  'do does did done have has had will would can could should shall may might must not no yes oh ooh yeah hey la na da ' +
  'just like when where what who how why all some any every one more most much very too again ever never still only ' +
  'know got get gonna wanna gotta let make made take come came goes going went say said tell feel want need ' +
  'there here now cause cuz baby away back time cant dont wont aint im ive youre were theyre thats').split(/\s+/));

/** Concrete words of the lyrics, chorus first, in order of first appearance: the song's own pictures. */
export function lyricImages(lyrics: string, max = 6): string[] {
  const sections: { chorus: boolean; lines: string[] }[] = [];
  let current = { chorus: false, lines: [] as string[] };
  for (const raw of lyrics.split(/\r?\n/)) {
    const line = raw.trim();
    const tag = /^\[([^\]]+)\]$/.exec(line);
    if (tag) {
      if (current.lines.length) sections.push(current);
      current = { chorus: /chorus|hook/i.test(tag[1] as string), lines: [] };
    } else if (line) current.lines.push(line);
  }
  if (current.lines.length) sections.push(current);
  const ordered = [...sections.filter((s) => s.chorus), ...sections.filter((s) => !s.chorus)].flatMap((s) => s.lines);
  const counts = new Map<string, { n: number; first: number }>();
  let position = 0;
  for (const line of ordered) {
    for (const word of line.toLowerCase().replace(/[’']/g, '').split(/[^a-z]+/)) {
      position += 1;
      if (word.length < 4 || STOP.has(word)) continue;
      const seen = counts.get(word);
      if (seen) seen.n += 1;
      else counts.set(word, { n: 1, first: position });
    }
  }
  return [...counts.entries()].sort((a, b) => b[1].n - a[1].n || a[1].first - b[1].first).slice(0, max).sort((a, b) => a[1].first - b[1].first).map(([word]) => word);
}

/** The genre words of a style line (its first two tags). */
function genreOf(style: string): string {
  return style.split(/[,;\n]+/).map((t) => t.trim()).filter(Boolean).slice(0, 2).join(', ');
}

export function moodOf(style: string): string {
  return MOODS.find(([re]) => re.test(style))?.[1] ?? 'evocative atmosphere, rich colour';
}

export function artStyleFor(seed: number): string {
  return ART_STYLES[Math.abs(seed) % ART_STYLES.length] as string;
}

const COVER_TAIL = 'square album cover art, striking composition, no text, no letters, no words, no watermark';

/** A picture prompt without a language model: genre, mood, the lyrics' own images and an art direction. */
export function templateCoverPrompt(source: CoverSource, seed: number): string {
  const images = lyricImages(source.lyrics);
  const genre = genreOf(source.style);
  const subject = images.length ? `a scene evoking ${images.join(', ')}` : source.title ? `a scene evoking "${source.title.slice(0, 80)}"` : 'an evocative scene';
  const parts = [
    `${source.album ? 'Album' : 'Single'} cover for a ${genre || 'modern'} ${source.album ? 'record' : 'song'}: ${subject}`,
    moodOf(source.style),
    artStyleFor(seed),
    COVER_TAIL,
  ];
  return parts.join(', ').slice(0, COVER_LIMITS.maxPrompt);
}

/** The language model's brief: one visual sentence, nothing to read in the picture. */
export function coverPromptMessages(source: CoverSource, seed: number): { role: 'system' | 'user'; content: string }[] {
  const system = [
    'You are an art director who designs album covers. Turn a song into ONE vivid picture description for an image model.',
    'Describe a single striking scene or symbol taken from the lyrics\' own images: subject, setting, light, colour palette and medium.',
    'Never put text, letters, titles, logos or band names in the picture. Never describe a real, named person.',
    'Answer with the description only: one paragraph of at most 40 words, no quotes, no preamble.',
  ].join(' ');
  const lyrics = source.lyrics.replace(/\n{3,}/g, '\n\n').slice(0, 1500);
  const user = [
    source.title ? `Title: ${source.title.slice(0, 80)}` : '',
    source.style ? `Style of music: ${source.style.slice(0, 300)}` : '',
    lyrics ? `${source.album ? 'Songs on the album' : 'Lyrics'}:\n${lyrics}` : '',
    `Art direction to lean towards: ${artStyleFor(seed)}.`,
  ].filter(Boolean).join('\n\n');
  return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

/** The model's answer as a prompt ('' when it gave nothing usable). */
export function parseCoverPrompt(text: string): string {
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/^\s*<\/think>/, '').replace(/```[a-z]*\n?|```/g, '').trim();
  const first = cleaned.split(/\n\s*\n/)[0] ?? '';
  const flat = first.replace(/\s+/g, ' ').replace(/^(description|prompt|cover)\s*:\s*/i, '').replace(/^["“']|["”']$/g, '').trim();
  if (flat.length < 12) return '';
  return `${flat.replace(/[.\s]+$/, '')}, ${COVER_TAIL}`.slice(0, COVER_LIMITS.maxPrompt);
}

/** An upgrade keeps the picture and asks for detail. */
export function upgradePrompt(base: string): string {
  const core = base.replace(new RegExp(`,?\\s*${COVER_TAIL}$`), '');
  return `The same album cover, same composition, subject and colours, redrawn at high fidelity: crisp fine detail, clean edges, rich texture, professional finish. ${core}. ${COVER_TAIL}`.slice(0, COVER_LIMITS.maxPrompt);
}

/** A change by instruction keeps everything else. */
export function modifyPrompt(instruction: string): string {
  return `Edit this album cover: ${instruction.trim().replace(/[.\s]+$/, '')}. Keep the rest of the picture, its composition and style the same.`.slice(0, COVER_LIMITS.maxPrompt);
}

/** Text for ffmpeg's drawtext, which reads `textfile` verbatim (no escaping problems); one line each, trimmed. */
export function overlayLines(album: Pick<SongAlbum, 'title' | 'artist'>): { title: string; artist: string } {
  const clean = (s: string): string => s.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  return { title: clean(album.title), artist: clean(album.artist) };
}

const quality = (value: unknown, allowed: readonly string[], fallback: CoverQuality, field = 'quality'): CoverQuality => {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string' || !allowed.includes(value)) throw unprocessable(`${field} must be one of: ${allowed.join(', ')}`);
  return value as CoverQuality;
};
const ALL_QUALITIES = [...COVER_DRAFT_QUALITIES, ...COVER_UPGRADE_QUALITIES] as const;

// ---- stored shape ---------------------------------------------------------------------------------------------

interface StoredVersion {
  id: string;
  role: CoverRole;
  /** The image job that painted it. */
  job?: string;
  /** An uploaded or composed file in `song`'s directory (default: this song). */
  file?: string;
  song?: string;
  prompt: string;
  prompt_by?: 'llm' | 'template' | 'user' | null;
  from?: string | null;
  created_at: number;
  width?: number | null;
  height?: number | null;
}

interface StoredCover {
  current: string | null;
  versions: StoredVersion[];
}

const storedCover = (record: JobRecord): StoredCover | null => {
  const raw = record.params.meta.cover;
  if (!isRecord(raw) || !Array.isArray(raw.versions)) return null;
  return { current: typeof raw.current === 'string' ? raw.current : null, versions: (raw.versions as unknown[]).filter(isRecord) as unknown as StoredVersion[] };
};

const storedAlbum = (record: JobRecord): SongAlbum | null => {
  const raw = record.params.meta.album;
  if (!isRecord(raw) || typeof raw.id !== 'string') return null;
  return { id: raw.id, title: String(raw.title ?? ''), artist: String(raw.artist ?? ''), overlay: raw.overlay === true };
};

interface PaintInput {
  songs: JobRecord[];
  role: CoverRole;
  prompt: string;
  quality: CoverQuality;
  seed: number;
  /** A picture the image model starts from (upgrade, modify). */
  reference?: string | null;
  /** The size of the result when not the quality's (modify keeps the source's size). */
  size?: number;
  from?: string | null;
  /** Let the language model write the prompt from this before the job queues. */
  source?: CoverSource | null;
  promptBy?: 'llm' | 'template' | 'user';
  batch?: boolean;
  /**
   * Paint the template's picture at once and the language model's right behind it (same seed): the first is on the
   * card within a second or two, whatever the model's latency, and a song that grabs the GPU meanwhile cannot hold
   * the draft back. Without an answer from the model the second is dropped.
   */
  quickFirst?: boolean;
}

/** The private spec / op mapping of Generators (manifest validation, dev stand-ins), used as is (as stems.ts does). */
interface GeneratorInternals {
  spec(model: string, op: string, spec: Record<string, unknown>, body: Record<string, unknown>): Record<string, unknown>;
  op(model: string, op: string): string;
}

const sixteen = (n: number): number => Math.max(256, Math.min(1536, Math.round(n / 16) * 16));

/**
 * The drawtext filters of an album overlay. The words are read from files with `expansion=none`, so an album title
 * such as `%{localtime}` or `%{eif:...}` is drawn as it is written, never evaluated by ffmpeg.
 */
export function overlayFilters(lines: { title: string; artist: string }, titleFile: string, artistFile: string): string[] {
  // A dark band at the bottom keeps the words readable on any picture; sizes follow the picture's height.
  return [
    "drawbox=x=0:y=ih*0.74:w=iw:h=ih*0.26:color=black@0.45:t=fill",
    ...(lines.title ? [`drawtext=font='DejaVu Sans':fontcolor=white:fontsize=h*0.075:x=(w-text_w)/2:y=h*0.78:textfile='${titleFile}':expansion=none:shadowcolor=black@0.6:shadowx=2:shadowy=2`] : []),
    ...(lines.artist ? [`drawtext=font='DejaVu Sans':fontcolor=white@0.85:fontsize=h*0.045:x=(w-text_w)/2:y=h*0.885:textfile='${artistFile}':expansion=none`] : []),
  ];
}

export class MusicCovers {
  /** Who asked for a cover whose prompt is still to be written (the LLM call is theirs). Lost on restart: template. */
  private readonly askers = new Map<string, Principal>();

  constructor(readonly api: Api) {
    api.jobs.preparers.set(COVER_PREPARER, (record) => this.prepare(record));
    api.jobs.on('event', (_id, event) => {
      if (event.type !== 'done' || event.job.kind !== 'image') return;
      const record = api.jobs.get(event.job.id);
      if (record && Array.isArray(record.params.meta.cover_of)) this.finished(record);
    });
  }

  private get jobs() {
    return this.api.jobs;
  }

  private get settings() {
    return this.api.config().music_covers;
  }

  available(): boolean {
    return this.api.pool.hasGenerator(COVER_MODEL);
  }

  // ---- views ----------------------------------------------------------------------------------------------

  /** A song's own cover record, or the one of the song it was made from (an edit, a voice swap, a split). */
  private coverOf(song: JobRecord): { cover: StoredCover; owner: JobRecord } | null {
    const own = storedCover(song);
    if (own) return { cover: own, owner: song };
    const parentId = song.params.meta.parent_id;
    if (typeof parentId !== 'string') return null;
    const parent = this.jobs.get(parentId);
    const inherited = parent && parent.kind === 'music' ? storedCover(parent) : null;
    return inherited && parent ? { cover: inherited, owner: parent } : null;
  }

  private versionState(version: StoredVersion): CoverVersion['state'] {
    if (!version.job) return 'succeeded';
    const job = this.jobs.get(version.job);
    if (!job) return 'failed';
    return job.state === 'loading' ? 'queued' : (job.state as CoverVersion['state']);
  }

  private versionView(song: JobRecord, version: StoredVersion): CoverVersion {
    const job = version.job ? this.jobs.get(version.job) : null;
    const result = job?.params.result ?? {};
    const prompt = typeof job?.params.public.prompt === 'string' && version.role !== 'modify' ? job.params.public.prompt : version.prompt;
    const promptBy = (job?.params.public.prompt_by as CoverVersion['prompt_by'] | undefined) ?? version.prompt_by ?? null;
    const base = `/v1/music/${song.id}/cover`;
    return {
      id: version.id,
      role: version.role,
      prompt,
      state: this.versionState(version),
      width: typeof result.width === 'number' ? result.width : version.width ?? null,
      height: typeof result.height === 'number' ? result.height : version.height ?? null,
      created_at: version.created_at,
      prompt_by: promptBy,
      from: version.from ?? null,
      url: `${base}?version=${version.id}`,
      thumb_url: `${base}?version=${version.id}&size=256`,
    };
  }

  /** The version on show: the picked one if it is finished, else the newest finished one. */
  private shown(cover: StoredCover): StoredVersion | null {
    const done = cover.versions.filter((v) => this.versionState(v) === 'succeeded');
    return done.find((v) => v.id === cover.current) ?? done[done.length - 1] ?? null;
  }

  /** `cover` of a song's job object; null when it has none. */
  view(song: JobRecord, full = false): SongCover | null {
    const found = this.coverOf(song);
    const album = storedAlbum(song);
    if (!found) return album || full ? { current: null, pending: null, url: null, thumb_url: null, versions_count: 0, ...(full ? { versions: [] } : {}), album } : null;
    const { cover } = found;
    const shown = this.shown(cover);
    const pending = [...cover.versions].reverse().find((v) => ['queued', 'running'].includes(this.versionState(v))) ?? null;
    const stamp = shown ? `version=${shown.id}${album?.overlay ? `&o=${createHash('sha1').update(`${album.title}\n${album.artist}`).digest('hex').slice(0, 8)}` : ''}` : '';
    return {
      current: shown?.id ?? null,
      pending: pending?.id ?? null,
      url: shown ? `/v1/music/${song.id}/cover?${stamp}` : null,
      thumb_url: shown ? `/v1/music/${song.id}/cover?${stamp}&size=256` : null,
      versions_count: cover.versions.length,
      ...(full ? { versions: cover.versions.map((v) => this.versionView(song, v)) } : {}),
      album,
    };
  }

  // ---- files ----------------------------------------------------------------------------------------------

  /** The picture of a version (the uploaded file or the image job's output). */
  private sourceFile(song: JobRecord, version: StoredVersion): string | null {
    if (version.file) {
      const holder = version.song && version.song !== song.id ? this.jobs.get(version.song) : song;
      const path = holder ? join(this.jobs.dirOf(holder), version.file) : null;
      return path && existsSync(path) ? path : null;
    }
    const job = version.job ? this.jobs.get(version.job) : null;
    return job && job.state === 'succeeded' ? this.jobs.file(job, 'image.png') ?? (job.outputs[0] ? this.jobs.file(job, job.outputs[0]) : null) : null;
  }

  private findVersion(song: JobRecord, id: string | null | undefined): { version: StoredVersion; owner: JobRecord } {
    const found = this.coverOf(song);
    if (!found) throw new ApiError(404, 'not_found', 'This song has no cover yet');
    const version = id ? found.cover.versions.find((v) => v.id === id) : this.shown(found.cover);
    if (!version) throw new ApiError(404, 'not_found', id ? 'Unknown cover version' : 'The cover is still being painted');
    return { version, owner: found.owner };
  }

  /**
   * The picture to show or embed: the version's file, with the album title and artist drawn on it when the album
   * asks, scaled to `size` (JPEG) when given. Derived files are kept next to the source.
   */
  async picture(song: JobRecord, versionId: string | null, size: number | null): Promise<{ path: string; mime: string }> {
    const { version, owner } = this.findVersion(song, versionId);
    const source = this.sourceFile(owner, version);
    if (!source) throw new ApiError(409, 'conflict', 'This cover is not ready yet');
    const album = storedAlbum(song);
    let path = source;
    if (album?.overlay && (album.title || album.artist)) path = await this.withOverlay(source, album);
    if (size === null) return { path, mime: path.endsWith('.jpg') ? 'image/jpeg' : path.endsWith('.webp') ? 'image/webp' : path.endsWith('.gif') ? 'image/gif' : 'image/png' };
    const target = join(dirname(path), `${path.split('/').pop()}.${size}.jpg`);
    if (!existsSync(target) || statSync(target).mtimeMs < statSync(path).mtimeMs) {
      // The demuxer comes from the first bytes (an uploaded cover), never from ffmpeg's probe.
      const demuxer = ffmpegInputFormat(fileHead(path), ['image']);
      if (!demuxer) return { path, mime: 'image/png' };
      const result = await ffmpeg(['-y', '-v', 'error', '-nostdin', ...demuxer, '-i', path, '-frames:v', '1', '-vf', `scale='min(${size},iw)':-2:flags=lanczos`, '-q:v', '3', target], { timeoutMs: 60_000 });
      if (result.code !== 0) return { path, mime: 'image/png' };
    }
    return { path: target, mime: 'image/jpeg' };
  }

  private async withOverlay(source: string, album: SongAlbum): Promise<string> {
    const lines = overlayLines(album);
    const key = createHash('sha1').update(`${lines.title}\n${lines.artist}`).digest('hex').slice(0, 10);
    const target = join(dirname(source), `${source.split('/').pop()}.album-${key}.png`);
    if (existsSync(target)) return target;
    const demuxer = ffmpegInputFormat(fileHead(source), ['image']);
    if (!demuxer) return source;
    const dir = dirname(source);
    const titleFile = join(dir, `.overlay-${key}-title.txt`);
    const artistFile = join(dir, `.overlay-${key}-artist.txt`);
    writeFileSync(titleFile, lines.title);
    writeFileSync(artistFile, lines.artist);
    const filters = overlayFilters(lines, titleFile, artistFile);
    const result = await ffmpeg(['-y', '-v', 'error', '-nostdin', ...demuxer, '-i', source, '-frames:v', '1', '-vf', filters.join(','), target], { timeoutMs: 60_000 });
    return result.code === 0 ? target : source;
  }

  /**
   * A finished export with the cover embedded (ID3 APIC for MP3, a PICTURE block for FLAC, `covr` for M4A) plus
   * title / artist / album tags. M4A is encoded here from a WAV (with or without a cover). Without a cover, or when
   * ffmpeg fails, the export itself comes back. `dir`: where to write when `exported` is the song's own master.
   */
  async embed(song: JobRecord, exported: string, format: string, dir: string | null = null): Promise<string> {
    if (!['mp3', 'flac', 'm4a'].includes(format)) return exported;
    const found = this.coverOf(song);
    const shown = found ? this.shown(found.cover) : null;
    let art: string | null = null;
    if (shown) {
      try {
        art = (await this.picture(song, shown.id, 1000)).path;
      } catch {
        art = null;
      }
    }
    const artFormat = art ? ffmpegInputFormat(fileHead(art), ['image']) : null;
    if (!artFormat) art = null;
    if (!art && format !== 'm4a') return exported;
    const album = storedAlbum(song);
    const title = typeof song.params.meta.name === 'string' ? song.params.meta.name : '';
    const key = createHash('sha1').update(JSON.stringify([exported, shown?.id ?? null, album, title, format])).digest('hex').slice(0, 12);
    const target = join(dir ?? dirname(exported), `tagged-${key}.${format}`);
    if (existsSync(target)) return target;
    const tags = ['-metadata', `title=${title}`, ...(album ? ['-metadata', `album=${album.title}`, '-metadata', `artist=${album.artist}`, '-metadata', `album_artist=${album.artist}`] : [])];
    const audio = format === 'm4a' ? ['-c:a', 'aac', '-b:a', '256k'] : ['-c:a', 'copy'];
    const picture = art
      ? [...(artFormat ?? []), '-i', art, '-map', '0:a', '-map', '1:v', '-c:v', format === 'flac' ? 'mjpeg' : 'copy', '-disposition:v', 'attached_pic', ...(format === 'mp3' ? ['-metadata:s:v', 'title=Album cover', '-metadata:s:v', 'comment=Cover (front)'] : [])]
      : ['-map', '0:a'];
    const result = await ffmpeg(['-y', '-v', 'error', '-nostdin', '-i', exported, ...picture, ...audio, ...(format === 'mp3' ? ['-id3v2_version', '3'] : []), ...(format === 'm4a' ? ['-movflags', '+faststart'] : []), ...tags, target], { timeoutMs: 180_000 });
    return result.code === 0 ? target : exported;
  }

  // ---- painting -------------------------------------------------------------------------------------------

  private canPaint(principal: Principal | null): boolean {
    return principal !== null && principalAllows(principal, 'images') && this.available();
  }

  private requirePaint(principal: Principal): void {
    if (!principalAllows(principal, 'images')) throw new ApiError(403, 'scope_denied', 'Painting a cover uses the image model: this needs the images scope as well as sound');
    if (!this.available()) throw new ApiError(503, 'model_unavailable', 'Cover art is not available: the image model is not installed on this server');
    // Covers are hidden jobs, outside the queue limits of the studios: a cap of their own keeps one account from
    // filling the image model's queue with them.
    const mine = (record: JobRecord): boolean => Array.isArray(record.params.meta.cover_of) && (principal.kind === 'key' ? record.keyId === principal.key.id : record.userId === principal.user.id);
    if (this.jobs.activeCount(mine) >= COVERS_IN_FLIGHT) throw new ApiError(429, 'rate_limited', `${COVERS_IN_FLIGHT} covers are already being painted for you: wait for one to finish`);
  }

  /** Submit a cover job and add it as a pending version of each song. */
  private paint(caller: Caller, input: PaintInput): JobRecord {
    const settings = COVER_QUALITY_SETTINGS[input.quality];
    const size = sixteen(input.size ?? settings.size);
    const internals = this.api.gen as unknown as GeneratorInternals;
    const spec = { prompt: input.prompt, width: size, height: size, seed: input.seed, steps: settings.steps, reference_images: input.reference ? [{ path: input.reference }] : [] };
    const id = this.jobs.newId('image');
    const llm = input.source && caller.principal && this.settings.llm_prompt && principalAllows(caller.principal, 'llm');
    const quick = llm && input.quickFirst ? this.paint(caller, { ...input, source: null, quickFirst: false }) : null;
    const first = input.songs[0];
    const meta: Record<string, unknown> = {
      hidden: true,
      // A cover belongs to its songs, not to the retention sweep of utility jobs; a form draft is swept unless used.
      keep: input.songs.length > 0,
      parent_id: first?.id ?? null,
      cover_of: input.songs.map((s) => s.id),
      cover_role: input.role,
      cover_quality: input.quality,
      name: null,
      favorite: false,
      logical_op: 'generate',
      ...(input.source ? { cover_source: input.source } : {}),
      ...(llm ? { prepare: { type: COVER_PREPARER } } : {}),
      ...(quick ? { cover_refines: quick.id } : {}),
    };
    const publicParams = { prompt: input.prompt, prompt_by: llm ? 'template' : input.promptBy ?? 'template', width: size, height: size, seed: input.seed, steps: settings.steps, quality: input.quality, role: input.role };
    // Before submit: the job may start (and its preparer ask for the asker) inside `submit`.
    if (llm && caller.principal) this.askers.set(id, caller.principal);
    let record: JobRecord;
    try {
      record = this.jobs.submit({
        id, kind: 'image', model: COVER_MODEL, op: internals.op(COVER_MODEL, 'generate'), spec: internals.spec(COVER_MODEL, 'generate', spec, {}),
        public: publicParams, meta, principal: caller.principal, cls: input.batch ? 'batch' : caller.cls, incognito: caller.incognito ?? null,
      });
    } catch (error) {
      this.askers.delete(id);
      throw error;
    }
    for (const song of input.songs) this.addVersion(song, { id: record.id, role: input.role, job: record.id, prompt: input.prompt, prompt_by: input.promptBy ?? null, from: input.from ?? null, created_at: nowS() });
    return record;
  }

  private addVersion(song: JobRecord, version: StoredVersion, makeCurrent = false): void {
    // A song that showed its parent's cover starts its own history from those versions.
    const found = this.coverOf(song);
    const base: StoredCover = found ? { current: found.cover.current, versions: found.owner.id === song.id ? found.cover.versions : found.cover.versions.map((v) => (v.file && !v.song ? { ...v, song: found.owner.id } : v)) } : { current: null, versions: [] };
    let versions = [...base.versions.filter((v) => v.id !== version.id), version];
    // Keep the history bounded: the oldest versions that are not on show go first.
    while (versions.length > COVER_LIMITS.maxVersions) {
      const drop = versions.findIndex((v) => v.id !== base.current);
      versions = versions.filter((_, i) => i !== drop);
    }
    this.jobs.patchMeta(song, { cover: { current: makeCurrent ? version.id : base.current, versions } });
  }

  /** Writes the prompt before the job queues: the language model's, or the template it was submitted with. */
  private async prepare(record: JobRecord): Promise<Record<string, unknown>> {
    const asker = this.askers.get(record.id);
    this.askers.delete(record.id);
    const source = record.params.meta.cover_source as CoverSource | undefined;
    // A second draft that only exists for the model's prompt: without one it ends at once, with no picture.
    const skip = (): Record<string, unknown> => (record.params.meta.cover_refines ? { [PREPARED_RESULT]: { files: [], metadata: { skipped: 'no prompt from the language model' } } } : {});
    if (!asker || !source) return skip();
    const settings = this.settings;
    const seed = typeof record.params.spec.seed === 'number' ? record.params.spec.seed : 0;
    try {
      const admission = this.api.ctx.llm.admit(asker, settings.prompt_model ?? undefined, 'batch');
      const result = await this.api.ctx.llm.runJson({
        admission,
        requestId: `req_cov${randomId(17)}`,
        route: '/v1/music/covers',
        kind: 'chat',
        body: { model: admission.model.id, messages: coverPromptMessages(source, seed), max_tokens: 110, temperature: 0.9, chat_template_kwargs: { enable_thinking: false } },
        clientIp: null,
        incognito: Boolean(record.incognito),
        signal: AbortSignal.timeout(settings.prompt_timeout_s * 1000),
      });
      const content = (result.body as { choices?: { message?: { content?: unknown } }[] }).choices?.[0]?.message?.content;
      const prompt = parseCoverPrompt(typeof content === 'string' ? content : '');
      if (!prompt) return skip();
      record.params.public = { ...record.params.public, prompt, prompt_by: 'llm' };
      return { prompt };
    } catch (error) {
      this.api.ctx.log.info({ job: record.id, err: errorMessage(error) }, 'cover prompt: no answer from the language model; the template draft stays');
      return skip();
    }
  }

  /** A cover job ended: on success it becomes the songs' current cover. */
  private finished(record: JobRecord): void {
    const refines = typeof record.params.meta.cover_refines === 'string' ? record.params.meta.cover_refines : null;
    const painted = record.state === 'succeeded' && record.outputs.length > 0;
    for (const id of record.params.meta.cover_of as unknown[]) {
      if (typeof id !== 'string') continue;
      const song = this.jobs.get(id);
      const cover = song ? storedCover(song) : null;
      if (!song || !cover || !cover.versions.some((v) => v.id === record.id)) continue;
      // A second draft that got no prompt (or failed) leaves no trace in the history.
      if (refines && !painted) {
        this.jobs.patchMeta(song, { cover: { ...cover, versions: cover.versions.filter((v) => v.id !== record.id) } });
        continue;
      }
      if (!painted) continue;
      // It replaces the quick draft only while that is still the one on show (not after an upload or a pick).
      if (refines && cover.current !== null && cover.current !== refines) continue;
      // A quick draft that lands after the model's version does not take its place.
      if (!refines && cover.current && this.jobs.get(cover.current)?.params.meta.cover_refines === record.id) continue;
      this.jobs.patchMeta(song, { cover: { ...cover, current: record.id } });
    }
  }

  private sourceOf(song: JobRecord): CoverSource {
    const pub = song.params.public;
    const lyrics = typeof song.params.result.lyrics === 'string' && song.params.result.lyrics ? song.params.result.lyrics : typeof pub.lyrics === 'string' ? pub.lyrics : '';
    return { title: typeof song.params.meta.name === 'string' ? song.params.meta.name : '', style: typeof pub.prompt === 'string' ? pub.prompt : '', lyrics: pub.instrumental === true ? '' : lyrics };
  }

  // ---- drafts on song requests --------------------------------------------------------------------------

  /**
   * After `POST /v1/music`: the songs share a draft cover (unless `cover: false`, or auto covers are off and the
   * request did not say `cover: true`), or adopt the form's draft (`cover_job_id`). Never fails the song request.
   */
  afterSongs(caller: Caller, songs: JobRecord[], body: Record<string, unknown>): void {
    if (songs.length === 0 || body.cover === false) return;
    const principal = caller.principal;
    try {
      if (typeof body.cover_job_id === 'string' && body.cover_job_id) {
        const draft = this.jobs.get(body.cover_job_id);
        if (draft && draft.kind === 'image' && this.jobs.visible(principal, draft) && Array.isArray(draft.params.meta.cover_of) && (draft.params.meta.cover_of as unknown[]).length === 0) {
          this.jobs.patchMeta(draft, { cover_of: songs.map((s) => s.id), parent_id: songs[0]?.id ?? null, keep: true });
          const prompt = typeof draft.params.public.prompt === 'string' ? draft.params.public.prompt : '';
          for (const song of songs) this.addVersion(song, { id: draft.id, role: 'draft', job: draft.id, prompt, created_at: nowS() }, draft.state === 'succeeded');
          return;
        }
      }
      if (!(body.cover === true || this.settings.auto) || !this.canPaint(principal)) return;
      const first = songs[0] as JobRecord;
      const source = this.sourceOf(first);
      const seed = randomInt(0, 2 ** 31 - 1);
      const level = quality(body.cover_quality, COVER_DRAFT_QUALITIES, this.settings.draft_quality);
      this.paint(caller, { songs, role: 'draft', prompt: templateCoverPrompt(source, seed), quality: level, seed, source, batch: true, quickFirst: true });
    } catch (error) {
      this.api.ctx.log.warn({ songs: songs.map((s) => s.id), err: errorMessage(error) }, 'could not start a draft cover for the songs');
    }
  }

  /** `POST /v1/music/covers`: a draft from the form's title, style and lyrics, before there is a song. */
  formDraft(caller: Caller, body: Record<string, unknown>): Record<string, unknown> {
    const principal = caller.principal as Principal;
    this.requirePaint(principal);
    const text = (name: string, max: number): string => {
      const value = body[name];
      if (value === undefined || value === null) return '';
      if (typeof value !== 'string' || value.length > max) throw unprocessable(`${name} must be a string of at most ${max} characters`);
      return value.trim();
    };
    const source: CoverSource = { title: text('title', 80) || text('name', 80), style: text('style', 1000) || text('prompt', 1000), lyrics: text('lyrics', 8000) };
    if (!source.title && source.style.length < 2 && source.lyrics.length < 2) throw unprocessable('Give a title, a style or some lyrics to paint a cover from');
    const seed = body.seed === undefined || body.seed === null ? randomInt(0, 2 ** 31 - 1) : Number(body.seed);
    if (!Number.isInteger(seed) || seed < 0 || seed > 2 ** 31 - 1) throw unprocessable('seed must be an integer from 0 to 2147483647');
    const level = quality(body.quality, COVER_DRAFT_QUALITIES, this.settings.draft_quality);
    const job = this.paint(caller, { songs: [], role: 'draft', prompt: templateCoverPrompt(source, seed), quality: level, seed, source, batch: true });
    return this.draftView(job);
  }

  draftView(job: JobRecord): Record<string, unknown> {
    return {
      cover_job_id: job.id,
      state: job.state,
      prompt: job.params.public.prompt ?? '',
      prompt_by: job.params.public.prompt_by ?? null,
      url: job.state === 'succeeded' ? `/v1/music/covers/${job.id}/image` : null,
      status_url: `/v1/music/covers/${job.id}`,
    };
  }

  formDraftJob(principal: Principal, id: string): JobRecord {
    const job = this.jobs.get(id);
    if (!job || job.kind !== 'image' || !Array.isArray(job.params.meta.cover_of) || !this.jobs.visible(principal, job)) throw new ApiError(404, 'not_found', 'Unknown cover');
    return job;
  }

  // ---- actions --------------------------------------------------------------------------------------------

  private pendingOn(song: JobRecord): boolean {
    const found = storedCover(song);
    return Boolean(found?.versions.some((v) => v.job && ['queued', 'running'].includes(this.versionState(v))));
  }

  /**
   * `POST /v1/music/{id}/cover` (one song) and `POST /v1/music/albums/{id}/cover` (every song of the album): upgrade,
   * new, modify, draft, upload or select. Returns the songs' cover view and the job, if one was started.
   */
  async act(caller: Caller, songs: JobRecord[], body: Record<string, unknown>, album = false): Promise<Record<string, unknown>> {
    const principal = caller.principal as Principal;
    const action = typeof body.action === 'string' ? body.action : '';
    if (!(COVER_ACTIONS as readonly string[]).includes(action)) throw unprocessable(`action must be one of: ${COVER_ACTIONS.join(', ')}`);
    const head = songs[0] as JobRecord;
    let job: JobRecord | null = null;
    const settings = this.settings;
    const seedOf = (): number => {
      if (body.seed === undefined || body.seed === null) return randomInt(0, 2 ** 31 - 1);
      const seed = Number(body.seed);
      if (!Number.isInteger(seed) || seed < 0 || seed > 2 ** 31 - 1) throw unprocessable('seed must be an integer from 0 to 2147483647');
      return seed;
    };
    const versionArg = typeof body.version === 'string' && body.version ? body.version : null;
    switch (action as CoverAction) {
      case 'select': {
        if (!versionArg) throw unprocessable('version is required to select a cover');
        for (const song of songs) {
          const { version } = this.findVersion(song, versionArg);
          if (this.versionState(version) !== 'succeeded') throw new ApiError(409, 'conflict', 'That cover is not finished');
          this.addVersion(song, version, true);
        }
        break;
      }
      case 'upload': {
        const blob = decodeBlob(body.image ?? body.file, { label: 'image', maxBytes: COVER_LIMITS.maxUploadBytes, families: ['image'], minSide: 64, maxSide: 8192 });
        const ext = blob.type?.ext ?? 'png';
        const versionId = `cup_${randomId(16)}`;
        for (const song of songs) {
          const dir = this.jobs.dirOf(song);
          mkdirSync(dir, { recursive: true });
          const file = `cover-${versionId}.${ext}`;
          writeFileSync(join(dir, file), blob.bytes);
          this.addVersion(song, { id: versionId, role: 'upload', file, prompt: '', prompt_by: 'user', created_at: nowS(), width: blob.size?.width ?? null, height: blob.size?.height ?? null }, true);
        }
        break;
      }
      default: {
        this.requirePaint(principal);
        if (songs.some((s) => this.pendingOn(s))) throw new ApiError(409, 'conflict', 'A cover for this song is still being painted: wait for it to finish');
        const albumInfo = album ? storedAlbum(head) : null;
        const source: CoverSource = albumInfo
          ? { title: albumInfo.title, style: [...new Set(songs.map((s) => this.sourceOf(s).style).filter(Boolean))].join(', ').slice(0, 600), lyrics: songs.map((s) => this.sourceOf(s).title).filter(Boolean).join('\n'), album: true }
          : this.sourceOf(head);
        if (action === 'draft' || action === 'new') {
          const seed = seedOf();
          const own = typeof body.prompt === 'string' ? body.prompt.trim() : '';
          if (own.length > COVER_LIMITS.maxPrompt) throw unprocessable(`prompt must be at most ${COVER_LIMITS.maxPrompt} characters`);
          const level = quality(body.quality, action === 'draft' ? COVER_DRAFT_QUALITIES : ALL_QUALITIES, settings.draft_quality);
          job = this.paint(caller, {
            songs, role: album ? 'album' : action === 'draft' ? 'draft' : 'new', prompt: own ? `${own}, ${COVER_TAIL}` : templateCoverPrompt(source, seed), quality: level, seed,
            source: own ? null : source, promptBy: own ? 'user' : 'template', batch: action === 'draft',
          });
        } else {
          // upgrade and modify start from a picture: the given version or the current one.
          const { version, owner } = this.findVersion(head, versionArg);
          const picture = this.sourceFile(owner, version);
          if (!picture) throw new ApiError(409, 'conflict', 'That cover is not finished yet');
          const shown = this.versionView(head, version);
          if (action === 'upgrade') {
            const level = quality(body.quality, ALL_QUALITIES, settings.upgrade_quality);
            // The same seed as the picture it starts from, so the refine pass stays close to it.
            const before = version.job ? this.jobs.get(version.job)?.params.public.seed : undefined;
            const seed = body.seed === undefined || body.seed === null ? (typeof before === 'number' ? before : randomInt(0, 2 ** 31 - 1)) : seedOf();
            job = this.paint(caller, { songs, role: 'upgrade', prompt: upgradePrompt(shown.prompt || templateCoverPrompt(source, seed)), quality: level, seed, reference: picture, from: version.id, promptBy: 'template' });
          } else {
            const instruction = typeof body.instruction === 'string' ? body.instruction.trim() : '';
            if (instruction.length < 2) throw unprocessable('instruction is required: say what to change ("make it night time")');
            if (instruction.length > COVER_LIMITS.maxInstruction) throw unprocessable(`instruction must be at most ${COVER_LIMITS.maxInstruction} characters`);
            const level = quality(body.quality, ALL_QUALITIES, settings.draft_quality);
            const side = Math.max(shown.width ?? 0, shown.height ?? 0);
            job = this.paint(caller, { songs, role: 'modify', prompt: modifyPrompt(instruction), quality: level, seed: seedOf(), reference: picture, from: version.id, ...(side && body.quality === undefined ? { size: Math.max(512, side) } : {}), promptBy: 'user' });
            for (const song of songs) {
              const cover = storedCover(song);
              if (cover) this.jobs.patchMeta(song, { cover: { ...cover, versions: cover.versions.map((v) => (v.id === job?.id ? { ...v, prompt: instruction } : v)) } });
            }
          }
        }
      }
    }
    const fresh = songs.map((s) => this.jobs.get(s.id) ?? s);
    return { cover: this.view(fresh[0] as JobRecord, true), songs: fresh.map((s) => ({ id: s.id, cover: this.view(s) })), job: job ? this.api.view(job) : null };
  }

  // ---- albums ---------------------------------------------------------------------------------------------

  private albumSongs(principal: Principal, albumId: string): JobRecord[] {
    const rows = this.api.ctx.db.all<{ id: string }>("SELECT id FROM jobs WHERE kind = 'music' AND json_extract(params, '$.meta.album.id') = ? ORDER BY created_at", albumId);
    return rows.map((row) => this.jobs.get(row.id)).filter((job): job is JobRecord => job !== null && this.jobs.visible(principal, job));
  }

  albumView(principal: Principal, albumId: string): Record<string, unknown> {
    const songs = this.albumSongs(principal, albumId);
    if (songs.length === 0) throw new ApiError(404, 'not_found', 'Unknown album');
    const info = storedAlbum(songs[0] as JobRecord) as SongAlbum;
    const cover = this.view(songs[0] as JobRecord);
    return { ...info, songs: songs.map((s) => ({ id: s.id, name: s.params.meta.name ?? null })), cover_url: cover?.url ?? null, thumb_url: cover?.thumb_url ?? null };
  }

  listAlbums(principal: Principal): Record<string, unknown> {
    const rows = this.api.ctx.db.all<{ album: string }>("SELECT DISTINCT json_extract(params, '$.meta.album.id') AS album FROM jobs WHERE kind = 'music' AND json_extract(params, '$.meta.album.id') IS NOT NULL");
    const albums: Record<string, unknown>[] = [];
    for (const row of rows) {
      try {
        albums.push(this.albumView(principal, row.album));
      } catch {
        // none of its songs are this caller's
      }
    }
    return { albums };
  }

  private songsFor(principal: Principal, ids: unknown, field: string): JobRecord[] {
    if (!Array.isArray(ids) || ids.length > 100 || ids.some((id) => typeof id !== 'string')) throw unprocessable(`${field} must be a list of at most 100 song ids`);
    return [...new Set(ids as string[])].map((id) => this.jobs.require(principal, id, ['music'], 'Unknown song id'));
  }

  private albumFields(body: Record<string, unknown>, base: SongAlbum): SongAlbum {
    const field = (name: string, max: number, fallback: string): string => {
      const value = body[name];
      if (value === undefined || value === null) return fallback;
      if (typeof value !== 'string' || value.length > max) throw unprocessable(`${name} must be a string of at most ${max} characters`);
      return value.trim();
    };
    if (body.overlay !== undefined && body.overlay !== null && typeof body.overlay !== 'boolean') throw unprocessable('overlay must be true or false');
    return { id: base.id, title: field('title', 80, base.title), artist: field('artist', 80, base.artist), overlay: typeof body.overlay === 'boolean' ? body.overlay : base.overlay };
  }

  /**
   * `POST /v1/music/albums`: songs grouped under a title and artist with one cover. The cover is the current cover
   * of `cover_from` (a song id), else a new one is painted when the caller may (`paint: false` skips that).
   */
  createAlbum(caller: Caller, body: Record<string, unknown>): Record<string, unknown> {
    const principal = caller.principal as Principal;
    const songs = this.songsFor(principal, body.song_ids, 'song_ids');
    if (songs.length === 0) throw unprocessable('song_ids must name at least one song');
    const album = this.albumFields(body, { id: `alb_${randomId(16)}`, title: '', artist: '', overlay: false });
    if (!album.title) throw unprocessable('title is required');
    for (const song of songs) this.jobs.patchMeta(song, { album });
    if (typeof body.cover_from === 'string' && body.cover_from) {
      const from = this.jobs.require(principal, body.cover_from, ['music'], 'Unknown song id');
      const { version, owner } = this.findVersion(from, null);
      const shared: StoredVersion = { ...version, role: version.role, ...(version.file ? { song: version.song ?? owner.id } : {}) };
      for (const song of songs) this.addVersion(song, shared, true);
    } else if (body.paint !== false && this.canPaint(principal) && !songs.some((s) => this.pendingOn(s))) {
      const seed = randomInt(0, 2 ** 31 - 1);
      const source: CoverSource = { title: album.title, style: [...new Set(songs.map((s) => this.sourceOf(s).style).filter(Boolean))].join(', ').slice(0, 600), lyrics: songs.map((s) => this.sourceOf(s).title).filter(Boolean).join('\n'), album: true };
      this.paint(caller, { songs, role: 'album', prompt: templateCoverPrompt(source, seed), quality: this.settings.draft_quality, seed, source, batch: true, quickFirst: true });
    }
    return this.albumView(principal, album.id);
  }

  /** `PATCH /v1/music/albums/{id}`: title, artist, overlay; `add` / `remove` song ids. */
  updateAlbum(principal: Principal, albumId: string, body: Record<string, unknown>): Record<string, unknown> {
    const songs = this.albumSongs(principal, albumId);
    if (songs.length === 0) throw new ApiError(404, 'not_found', 'Unknown album');
    const album = this.albumFields(body, storedAlbum(songs[0] as JobRecord) as SongAlbum);
    const removing = body.remove === undefined ? [] : this.songsFor(principal, body.remove, 'remove').map((s) => s.id);
    const adding = body.add === undefined ? [] : this.songsFor(principal, body.add, 'add');
    const shown = this.coverOf(songs[0] as JobRecord);
    const version = shown ? this.shown(shown.cover) : null;
    for (const song of songs) {
      if (removing.includes(song.id)) this.jobs.patchMeta(song, { album: null });
      else this.jobs.patchMeta(song, { album });
    }
    for (const song of adding) {
      this.jobs.patchMeta(song, { album });
      if (version && shown) this.addVersion(song, version.file ? { ...version, song: version.song ?? shown.owner.id } : version, true);
    }
    const left = this.albumSongs(principal, albumId);
    return left.length ? this.albumView(principal, albumId) : { id: albumId, songs: [], deleted: true };
  }

  /** `DELETE /v1/music/albums/{id}`: the songs leave the album and keep their covers. */
  deleteAlbum(principal: Principal, albumId: string): Record<string, unknown> {
    const songs = this.albumSongs(principal, albumId);
    if (songs.length === 0) throw new ApiError(404, 'not_found', 'Unknown album');
    for (const song of songs) this.jobs.patchMeta(song, { album: null });
    return { id: albumId, deleted: true, songs: songs.map((s) => s.id) };
  }

  albumSongsOf(principal: Principal, albumId: string): JobRecord[] {
    const songs = this.albumSongs(principal, albumId);
    if (songs.length === 0) throw new ApiError(404, 'not_found', 'Unknown album');
    return songs;
  }
}

// ---- routes -----------------------------------------------------------------------------------------------------

const qs = (rc: RouteContext, name: string): string | undefined => {
  const value = (rc.req.query as Record<string, string | string[] | undefined>)[name];
  return Array.isArray(value) ? value[0] : value;
};

/** The song routes' body (JSON, or multipart for an upload). */
function body(rc: RouteContext): Record<string, unknown> {
  const raw = rc.req.body;
  if (Buffer.isBuffer(raw)) return bodyObject(raw, rc.req.headers['content-type']);
  return isRecord(raw) ? raw : {};
}

export function coverRoutes(api: Api, covers: MusicCovers): RouteDef[] {
  const routes: RouteDef[] = [];
  const add = (method: RouteDef['method'], path: string, handler: (rc: RouteContext, who: Principal) => unknown, options: { bodyLimit?: number; generation?: boolean } = {}): void => {
    routes.push({ method, path, profiles: API_PROFILES, auth: { scope: 'sound' }, dialect: 'moonpie', bodyLimit: options.bodyLimit, generation: options.generation, handler: (rc) => handler(rc, rc.principal as Principal) });
  };
  const song = (who: Principal, rc: RouteContext): JobRecord => api.job(who, (rc.req.params as { id: string }).id, ['music'], 'Unknown song id');
  const sizeOf = (rc: RouteContext): number | null => {
    const raw = qs(rc, 'size');
    if (raw === undefined || raw === '') return null;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 32 || n > 2048) throw unprocessable('size must be a whole number of pixels from 32 to 2048');
    return n;
  };
  const sendPicture = (rc: RouteContext, picture: { path: string; mime: string }, name: string): void => {
    const ext = picture.mime === 'image/jpeg' ? 'jpg' : picture.mime.split('/')[1] ?? 'png';
    // Version URLs never change content: let the browser keep them.
    sendFile(rc, picture.path, { mime: picture.mime, filename: `${name}.${ext}`, inline: qs(rc, 'download') !== '1', cacheControl: qs(rc, 'version') ? 'private, max-age=86400' : 'private, no-store' });
  };

  // A draft from the form, before there is a song.
  add('POST', '/v1/music/covers', (rc, who) => {
    const made = covers.formDraft(api.caller(rc, who), body(rc));
    void rc.reply.code(202);
    return made;
  }, { generation: true });
  add('GET', '/v1/music/covers/:id', (rc, who) => covers.draftView(covers.formDraftJob(who, (rc.req.params as { id: string }).id)));
  add('GET', '/v1/music/covers/:id/image', async (rc, who) => {
    const job = covers.formDraftJob(who, (rc.req.params as { id: string }).id);
    const file = job.state === 'succeeded' ? api.jobs.file(job, 'image.png') : null;
    if (!file) throw new ApiError(409, 'conflict', 'This cover is not ready yet');
    sendFile(rc, file, { mime: 'image/png', filename: 'cover.png', inline: true, cacheControl: 'private, max-age=86400' });
  });

  // A song's cover.
  add('GET', '/v1/music/:id/cover', async (rc, who) => {
    const record = song(who, rc);
    const picture = await covers.picture(record, qs(rc, 'version') ?? null, sizeOf(rc));
    sendPicture(rc, picture, `${safeStem(record.params.meta.name, `song-${record.id.slice(4, 12)}`)}-cover`);
  });
  add('GET', '/v1/music/:id/cover/versions', (rc, who) => covers.view(song(who, rc), true));
  add('POST', '/v1/music/:id/cover', (rc, who) => covers.act(api.caller(rc, who), [song(who, rc)], body(rc)), { bodyLimit: 24 * MIB, generation: true });

  // Albums.
  add('GET', '/v1/music/albums', (_rc, who) => covers.listAlbums(who));
  add('POST', '/v1/music/albums', (rc, who) => covers.createAlbum(api.caller(rc, who), body(rc)), { generation: true });
  add('GET', '/v1/music/albums/:album', (rc, who) => covers.albumView(who, (rc.req.params as { album: string }).album));
  add('PATCH', '/v1/music/albums/:album', (rc, who) => covers.updateAlbum(who, (rc.req.params as { album: string }).album, body(rc)));
  add('DELETE', '/v1/music/albums/:album', (rc, who) => covers.deleteAlbum(who, (rc.req.params as { album: string }).album));
  add('POST', '/v1/music/albums/:album/cover', (rc, who) => covers.act(api.caller(rc, who), covers.albumSongsOf(who, (rc.req.params as { album: string }).album), body(rc), true), { bodyLimit: 24 * MIB, generation: true });
  return routes;
}
