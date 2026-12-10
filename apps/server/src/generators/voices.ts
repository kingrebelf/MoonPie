import { createHash, randomBytes } from 'node:crypto';
import { refuseInIncognito } from '../incognito.js';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CHATTERBOX_MTL_LANGUAGES,
  COSYVOICE_TAGS,
  EMOTION_PRESETS,
  INDEXTTS_EMOTIONS,
  KOKORO_LANGUAGES,
  VOICE_ENGINES,
  engineInfo,
  SPEECH_PARAMS,
  SPEECH_SAMPLE_RATES,
  parseSpeechMarkup,
  presetValues,
  type VoiceEngine,
  type VoiceLibraryEntry,
  type VoiceLimits,
  type VoiceMixPart,
} from '@moonpie/shared';
import { isAdmin, principalActor, type Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { ApiError } from '../http/errors.js';
import { API_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import { isRecord, nowS, writeFileAtomic } from '../util/misc.js';
import type { Api } from './api.js';
import { mimeFor, sendFile } from './files.js';
import { voiceScript } from './training/voice-scripts.js';
import { profileSummary, speechAdapterPath, speechReferences, type StoredProfile, type VoiceProfiles } from './voice-profiles.js';
import type { JobRecord } from './jobs.js';
import { ffmpeg } from './media.js';
import { bodyObject, decodeBlob, ffmpegInputFormat } from './uploads.js';

/**
 * The voice library: cloned voices (a cleaned reference sample for Chatterbox) and Kokoro blends, kept where the
 * avatar has always kept its voice samples (`outputs/avatar/voices/<id>.wav` + `<id>.json`), so the avatar and the
 * Voice studio share one store. Ownership is the avatar's rule: a voice with no owner (built-in, imported, made
 * before owners existed) is shared; one a caller makes is theirs; admins see all.
 *
 * `/v1/audio/voices/*` (scope `voice`) is the API; the avatar's legacy routes keep their answers and wording.
 */

const CLONE_ID = /^v[0-9a-f]{8}$/;
const BLEND_ID = /^b[0-9a-f]{8}$/;
const MIB = 1024 * 1024;
const SR = 24000;
const LANGUAGE_ALIASES: Record<string, string> = { 'en-us': 'a', en: 'a', 'en-gb': 'b', es: 'e', fr: 'f', 'fr-fr': 'f', hi: 'h', it: 'i', pt: 'p', 'pt-br': 'p' };
const BUILTIN_ID = /^[a-z]{2}_[a-z0-9_]{1,40}$/;
/** What a voice says when it introduces itself (built-in and blend previews). */
export const PREVIEW_TEXT = 'Hello! This is how I sound. I can read your stories, your scripts, and your messages.';

export interface VoiceLimitsConfig {
  max_per_owner: number;
  creates_per_hour: number;
  min_seconds: number;
  max_seconds: number;
  max_upload_mb: number;
}
export const VOICE_LIMIT_DEFAULTS: VoiceLimitsConfig = { max_per_owner: 30, creates_per_hour: 20, min_seconds: 5, max_seconds: 20, max_upload_mb: 40 };

export interface VoiceRow {
  id: string;
  name: string;
  owner?: string;
  type?: 'clone' | 'blend';
  description?: string;
  language?: string;
  tags?: string[];
  created_at?: number;
  updated_at?: number;
  seconds?: number;
  source?: VoiceLibraryEntry['source'];
  consent?: { given: boolean; at: number; by: string | null } | null;
  sha256?: string;
  mix?: VoiceMixPart[];
  /** A voice profile: many recordings (voice-profiles.ts). Absent on a single-clip clone made before profiles. */
  profile?: StoredProfile;
}

/** A voice named in a speech request, as the speech spec needs it. */
export interface ResolvedVoice {
  type: 'builtin' | 'clone' | 'blend';
  id: string;
  name: string | null;
  samplePath?: string;
  /** A voice profile's kept speech recordings, best first (multi-reference cloning). */
  references?: { path: string; text: string | null }[];
  /** The engine `auto` picks for this voice (a voice profile with transcripts: CosyVoice when it is installed). */
  preferredEngine?: VoiceEngine;
  /** A voice profile's speech model (Chatterbox LoRA): Chatterbox (English) speaks with it. */
  speechAdapter?: string;
  mix?: VoiceMixPart[];
  language?: string;
}

const bad = (message: string, param?: string): ApiError => new ApiError(422, 'invalid_request', message, param ? { param } : {});

function cleanText(value: unknown, field: string, max: number, fallback = ''): string {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string') throw bad(`${field} must be text`, field);
  const text = value.replace(/\s+/g, ' ').trim();
  if (text.length > max) throw bad(`${field} must be at most ${max} characters`, field);
  return text;
}

function cleanTags(value: unknown): string[] {
  if (value === undefined || value === null || value === '') return [];
  const list = typeof value === 'string' ? value.split(',') : Array.isArray(value) ? value : null;
  if (!list) throw bad('tags must be a list of words (or one comma-separated string)', 'tags');
  const tags = [...new Set(list.map((tag) => (typeof tag === 'string' ? tag.trim().toLowerCase().slice(0, 24) : '')).filter(Boolean))];
  if (tags.length > 8) throw bad('at most 8 tags', 'tags');
  return tags;
}

/** `mix` of a blend or a speech request: 1 to 3 Kokoro voices, weights > 0 normalised to sum 1. */
export function cleanMix(value: unknown, field = 'mix', min = 2): VoiceMixPart[] {
  if (!Array.isArray(value)) throw bad(`${field} must be a list of {voice, weight}`, field);
  const merged = new Map<string, number>();
  for (const part of value) {
    if (!isRecord(part) || typeof part.voice !== 'string' || !BUILTIN_ID.test(part.voice)) throw bad(`${field}: every part needs a built-in Kokoro voice id (like af_heart)`, field);
    const weight = part.weight === undefined ? 1 : part.weight;
    if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0 || weight > 100) throw bad(`${field}: weights are numbers from 0 to 100`, field);
    if (weight > 0) merged.set(part.voice, (merged.get(part.voice) ?? 0) + weight);
  }
  if (merged.size < min || merged.size > 3) throw bad(`${field}: blend ${min === 1 ? '1' : '2'} to 3 different voices with a weight above 0`, field);
  const total = [...merged.values()].reduce((sum, weight) => sum + weight, 0);
  return [...merged.entries()].map(([voice, weight]) => ({ voice, weight: Math.round((weight / total) * 1000) / 1000 }));
}

export function kokoroLanguage(value: unknown, field = 'language'): string {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') throw bad(`${field} must be a Kokoro language letter (${Object.keys(KOKORO_LANGUAGES).join(', ')})`, field);
  const letter = LANGUAGE_ALIASES[value.toLowerCase()] ?? value.toLowerCase();
  if (!(letter in KOKORO_LANGUAGES)) throw bad(`${field} must be one of ${Object.keys(KOKORO_LANGUAGES).join(', ')} (${Object.values(KOKORO_LANGUAGES).join(', ')})`, field);
  return letter;
}

/** A voice with no owner (missing, null or empty) is shared: anyone may use it, only an admin may change it (SEC-36). */
export function sharedVoice(owner: unknown): boolean {
  return owner === undefined || owner === null || owner === '';
}

export class VoiceLibrary {
  /** Creation times per owner, for the hourly limit (in memory: a restart forgives). */
  private readonly made = new Map<string, number[]>();
  /**
   * The engine `auto` speaks a voice profile with (set by the extension): CosyVoice when its worker is installed and
   * healthy and the setting allows it, since it clones a profile best (docs/benchmarks/voice-cloning.md); null =
   * Chatterbox, as for every other cloned voice.
   */
  profileEngine: () => VoiceEngine | null = () => null;

  constructor(
    private readonly ctx: AppContext,
    readonly dir: string,
    private readonly limitsOf: () => VoiceLimitsConfig = () => VOICE_LIMIT_DEFAULTS,
  ) {}

  limits(): VoiceLimits {
    const l = this.limitsOf();
    return { max_voices: l.max_per_owner, creates_per_hour: l.creates_per_hour, min_seconds: l.min_seconds, max_seconds: l.max_seconds, max_upload_bytes: l.max_upload_mb * MIB, accepted: ['wav', 'mp3', 'm4a', 'ogg', 'webm', 'flac', 'opus', 'aac'] };
  }

  // ---- storage ------------------------------------------------------------------------------------------------

  /** The stored row of a voice (no ownership check). */
  read(id: string): VoiceRow | null {
    try {
      const row = JSON.parse(readFileSync(join(this.dir, `${id}.json`), 'utf8')) as unknown;
      return isRecord(row) && typeof row.id === 'string' ? (row as unknown as VoiceRow) : null;
    } catch {
      return null;
    }
  }

  write(row: VoiceRow): void {
    mkdirSync(this.dir, { recursive: true });
    writeFileAtomic(join(this.dir, `${row.id}.json`), JSON.stringify(row), 0o640);
  }

  /** The avatar's rule: no owner = shared; otherwise the owner's (and every admin's). */
  mine(principal: Principal | null, owner: unknown): boolean {
    if (sharedVoice(owner)) return true;
    if (!principal) return false;
    return isAdmin(principal) || owner === principalActor(principal);
  }

  private rows(principal: Principal | null): VoiceRow[] {
    if (!existsSync(this.dir)) return [];
    const rows: VoiceRow[] = [];
    for (const name of readdirSync(this.dir).filter((entry) => entry.endsWith('.json')).sort()) {
      const id = name.slice(0, -5);
      if (!CLONE_ID.test(id) && !BLEND_ID.test(id)) continue;
      const row = this.read(id);
      if (!row || !this.mine(principal, row.owner)) continue;
      if (CLONE_ID.test(id) && !row.profile && !existsSync(join(this.dir, `${id}.wav`))) continue;
      rows.push(row);
    }
    return rows;
  }

  private entry(principal: Principal | null, row: VoiceRow): VoiceLibraryEntry {
    const type = BLEND_ID.test(row.id) ? 'blend' : 'clone';
    const owner = !row.owner ? 'shared' : principal && row.owner === principalActor(principal) ? 'you' : 'other';
    const base = `/v1/audio/voices/${row.id}`;
    const out: VoiceLibraryEntry = {
      id: row.id,
      type,
      engine: type === 'blend' ? 'kokoro' : (this.profileVoiceEngine(row) ?? 'chatterbox'),
      name: row.name,
      description: row.description ?? '',
      language: row.language ?? '',
      tags: row.tags ?? [],
      owner,
      created_at: row.created_at ?? null,
      updated_at: row.updated_at ?? null,
      preview_url: `${base}/preview`,
    };
    if (type === 'clone') {
      const hasWav = existsSync(join(this.dir, `${row.id}.wav`));
      out.seconds = hasWav ? (row.seconds ?? this.wavSeconds(join(this.dir, `${row.id}.wav`))) : 0;
      out.source = row.source ?? 'legacy';
      out.consent = row.consent ?? null;
      if (hasWav) out.sample_url = `${base}/sample`;
      if (row.profile) out.profile = profileSummary(row.profile, existsSync(join(this.dir, `${row.id}.sung.wav`)));
    } else out.mix = row.mix ?? [];
    return out;
  }

  wavSeconds(file: string): number {
    try {
      return Math.round(((statSync(file).size - 44) / (SR * 2)) * 100) / 100;
    } catch {
      return 0;
    }
  }

  /** The engine `auto` speaks this voice with when it is a voice profile (see `profileEngine`), else null. */
  private profileVoiceEngine(row: VoiceRow): VoiceEngine | null {
    if (!row.profile) return null;
    const refs = speechReferences(this.dir, row);
    return refs.length >= 2 && refs.some((r) => r.text) ? this.profileEngine() : null;
  }

  list(principal: Principal | null): VoiceLibraryEntry[] {
    return this.rows(principal).map((row) => this.entry(principal, row));
  }

  /** The legacy avatar list: clones only, `{id, name}`. */
  legacyRows(principal: Principal | null): Record<string, unknown>[] {
    return this.rows(principal).filter((row) => CLONE_ID.test(row.id)).map((row) => ({ id: row.id, name: row.name }));
  }

  /** The row of a voice the caller may use (404 otherwise). */
  own(principal: Principal | null, id: string, message = 'Unknown voice'): VoiceRow {
    if (!CLONE_ID.test(id) && !BLEND_ID.test(id)) throw new ApiError(404, 'not_found', message);
    const row = this.read(id);
    if (!row || !this.mine(principal, row.owner) || (CLONE_ID.test(id) && !row.profile && !existsSync(join(this.dir, `${id}.wav`)))) throw new ApiError(404, 'not_found', message);
    return row;
  }

  get(principal: Principal | null, id: string): VoiceLibraryEntry {
    return this.entry(principal, this.own(principal, id));
  }

  /** The WAV of a clone the caller may use, or null (the avatar falls back to the built-in voice). */
  samplePath(principal: Principal | null, id: unknown): string | null {
    if (typeof id !== 'string' || !CLONE_ID.test(id)) return null;
    const row = this.read(id);
    const wav = join(this.dir, `${id}.wav`);
    return row && this.mine(principal, row.owner) && existsSync(wav) ? wav : null;
  }

  /** A speech request's `voice`: a library voice the caller may use, or a built-in name; unknown library ids are 404. */
  resolve(principal: Principal | null, voice: unknown): ResolvedVoice | null {
    if (typeof voice !== 'string') return null;
    if (CLONE_ID.test(voice) || BLEND_ID.test(voice)) {
      const row = this.own(principal, voice, `Unknown voice ${voice}: it is not in your voice library (see GET /v1/audio/voices)`);
      if (BLEND_ID.test(voice)) return { type: 'blend', id: voice, name: row.name, mix: row.mix ?? [], language: row.language ?? '' };
      const samplePath = join(this.dir, `${voice}.wav`);
      if (!existsSync(samplePath)) throw new ApiError(409, 'conflict', `The voice ${row.name} has no speech recordings yet: add one (POST /v1/audio/voices/${voice}/samples with kind "speech") before speaking with it`);
      const references = row.profile ? speechReferences(this.dir, row) : [];
      // A trained speech model is Chatterbox's: auto speaks the voice with Chatterbox then.
      const adapter = row.profile?.speech_model?.state === 'ready' && existsSync(speechAdapterPath(this.dir, voice)) ? speechAdapterPath(this.dir, voice) : null;
      const withAdapter = adapter ? { speechAdapter: adapter, preferredEngine: 'chatterbox' as VoiceEngine } : {};
      if (references.length < 2) return { type: 'clone', id: voice, name: row.name, samplePath, ...withAdapter };
      const preferred = references.some((r) => r.text) ? this.profileEngine() : null;
      return { type: 'clone', id: voice, name: row.name, samplePath, references, ...(preferred ? { preferredEngine: preferred } : {}), ...withAdapter };
    }
    return { type: 'builtin', id: voice, name: null };
  }

  // ---- abuse guard ----------------------------------------------------------------------------------------------

  admit(principal: Principal | null): string {
    const owner = principal ? principalActor(principal) : 'anonymous';
    const limits = this.limitsOf();
    const count = this.rows(principal).filter((row) => row.owner === owner).length;
    if (count >= limits.max_per_owner) throw new ApiError(409, 'conflict', `You have ${count} voices, the most one account may keep (${limits.max_per_owner}). Delete one first.`);
    const now = nowS();
    const recent = (this.made.get(owner) ?? []).filter((time) => now - time < 3600);
    if (recent.length >= limits.creates_per_hour) {
      const wait = Math.max(1, Math.ceil(3600 - (now - (recent[0] as number))));
      throw new ApiError(429, 'rate_limited', `At most ${limits.creates_per_hour} new voices an hour; try again in ${Math.ceil(wait / 60)} minutes`, { retryAfterS: wait });
    }
    this.made.set(owner, recent);
    return owner;
  }

  madeOne(owner: string): void {
    this.made.set(owner, [...(this.made.get(owner) ?? []), nowS()]);
  }

  audit(principal: Principal | null, action: string, id: string, detail: Record<string, unknown>): void {
    try {
      this.ctx.audit.record({ action, actor: principal, target: id, detail });
    } catch {
      // The audit log is closed (shutdown); the action itself went through.
    }
  }

  // ---- making voices ------------------------------------------------------------------------------------------

  /**
   * A clone from a recording: rumble cut, silence removed at the start, longer pauses cut down to 0.4 s,
   * loudness evened out (-20 LUFS), mono 24 kHz, at most `max_seconds`. `legacy`: the avatar's routes (their 3 s
   * minimum, the leading-silence-only recipe, their wording, no consent).
   */
  async clone(principal: Principal | null, input: { bytes: Buffer; inputFormat?: string[]; name: string; description?: string; language?: string; tags?: string[]; consent: boolean; source: NonNullable<VoiceLibraryEntry['source']>; legacy?: boolean; clip?: { start: number; end: number | null } }): Promise<VoiceLibraryEntry & { warnings: string[] }> {
    const limits = this.limitsOf();
    if (!input.legacy && input.consent !== true) throw bad('Confirm that you have the right to use this voice (consent: true)', 'consent');
    // Typed by the first bytes, and that type is handed to ffmpeg as -f: a "recording" that is really a DASH or HLS
    // playlist must never reach ffmpeg's probe (it would fetch the URLs inside). Raw call PCM comes with its format.
    const inputFormat = input.inputFormat?.length ? input.inputFormat : ffmpegInputFormat(input.bytes, ['audio', 'video']);
    if (!inputFormat) {
      if (input.legacy) throw new ApiError(422, 'invalid_request', 'That recording could not be read, or holds less than 3 seconds of speech');
      throw bad('That file could not be read as audio. Send WAV, MP3, M4A, OGG, WebM or FLAC.', 'audio');
    }
    const owner = this.admit(principal);
    const id = `v${randomBytes(4).toString('hex')}`;
    mkdirSync(this.dir, { recursive: true });
    const raw = join(this.dir, `${id}.upload`);
    const wav = join(this.dir, `${id}.wav`);
    writeFileSync(raw, input.bytes, { mode: 0o640 });
    const filters = input.legacy
      ? 'highpass=f=70,silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.1,loudnorm=I=-20'
      : 'highpass=f=70,silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.1:stop_periods=-1:stop_duration=0.4:stop_threshold=-45dB,loudnorm=I=-20';
    const clip = input.clip ? ['-ss', String(input.clip.start), ...(input.clip.end !== null ? ['-t', String(Math.max(0.1, input.clip.end - input.clip.start))] : [])] : [];
    const maxOut = input.legacy ? 20 : limits.max_seconds;
    const result = await ffmpeg(['-y', '-v', 'error', '-nostdin', ...inputFormat, ...clip, '-i', raw, '-t', '900', '-vn', '-ac', '1', '-ar', String(SR), '-af', filters, '-t', String(maxOut), wav], { timeoutMs: 180_000 });
    rmSync(raw, { force: true });
    const seconds = existsSync(wav) ? this.wavSeconds(wav) : 0;
    const minimum = input.legacy ? 3 : limits.min_seconds;
    if (result.code !== 0 || seconds < minimum) {
      rmSync(wav, { force: true });
      if (input.legacy) throw new ApiError(422, 'invalid_request', 'That recording could not be read, or holds less than 3 seconds of speech');
      if (result.code !== 0) throw bad('That file could not be read as audio. Send WAV, MP3, M4A, OGG, WebM or FLAC.', 'audio');
      throw bad(`That recording holds ${seconds.toFixed(1)} s of speech once the silences are removed; a clone needs at least ${minimum} s (10 to 20 s is best).`, 'audio');
    }
    const warnings: string[] = [];
    if (!input.legacy && seconds < 10) warnings.push(`Only ${seconds.toFixed(1)} s of speech: 10 to 20 s of clear speech clones better.`);
    const now = nowS();
    const row: VoiceRow = input.legacy
      ? { id, name: input.name.trim().slice(0, 40) || 'My voice', ...(principal ? { owner } : {}) }
      : {
          id,
          name: input.name,
          ...(principal ? { owner } : {}),
          type: 'clone',
          description: input.description ?? '',
          language: input.language ?? '',
          tags: input.tags ?? [],
          created_at: now,
          updated_at: now,
          seconds,
          source: input.source,
          consent: { given: true, at: now, by: principal ? principalActor(principal) : null },
          sha256: createHash('sha256').update(readFileSync(wav)).digest('hex'),
        };
    if (input.legacy) Object.assign(row, { created_at: now, updated_at: now, seconds, source: input.source, type: 'clone' });
    this.write(row);
    this.madeOne(owner);
    this.audit(principal, 'voice.create', id, { type: 'clone', name: row.name, source: input.source, seconds, consent: !input.legacy });
    return { ...this.entry(principal, row), warnings };
  }

  blend(principal: Principal | null, input: Record<string, unknown>): VoiceLibraryEntry {
    const name = cleanText(input.name, 'name', 60);
    if (!name) throw bad('name is required', 'name');
    const mix = cleanMix(input.mix);
    const language = kokoroLanguage(input.language);
    const owner = this.admit(principal);
    const now = nowS();
    const row: VoiceRow = { id: `b${randomBytes(4).toString('hex')}`, name, ...(principal ? { owner } : {}), type: 'blend', description: cleanText(input.description, 'description', 280), language, tags: cleanTags(input.tags), created_at: now, updated_at: now, mix };
    this.write(row);
    this.madeOne(owner);
    this.audit(principal, 'voice.create', row.id, { type: 'blend', name, mix });
    return this.entry(principal, row);
  }

  update(principal: Principal | null, id: string, input: Record<string, unknown>): VoiceLibraryEntry {
    const row = this.own(principal, id);
    if (sharedVoice(row.owner) && principal && !isAdmin(principal)) throw new ApiError(403, 'forbidden', 'A shared voice can only be changed by an admin');
    if (input.name !== undefined) {
      const name = cleanText(input.name, 'name', 60);
      if (!name) throw bad('name must not be blank', 'name');
      row.name = name;
    }
    if (input.description !== undefined) row.description = cleanText(input.description, 'description', 280);
    if (input.tags !== undefined) row.tags = cleanTags(input.tags);
    if (input.language !== undefined) row.language = BLEND_ID.test(id) ? kokoroLanguage(input.language) : cleanText(input.language, 'language', 40);
    if (input.mix !== undefined) {
      if (!BLEND_ID.test(id)) throw bad('mix: only a blend has a mix', 'mix');
      row.mix = cleanMix(input.mix);
    }
    row.updated_at = nowS();
    this.write(row);
    this.audit(principal, 'voice.update', id, { name: row.name });
    return this.entry(principal, row);
  }

  /** Delete; somebody else's voice is, to this caller, a voice that does not exist (`quiet`: no 404, the legacy rule). */
  remove(principal: Principal | null, id: string, quiet = false): boolean {
    if (!CLONE_ID.test(id) && !BLEND_ID.test(id)) throw new ApiError(404, 'not_found', 'Unknown voice');
    const row = this.read(id);
    // A shared voice (no owner) can be deleted by an admin only, on every route (the legacy avatar route included).
    if (row && sharedVoice(row.owner) && principal && !isAdmin(principal)) throw new ApiError(403, 'forbidden', 'A shared voice can only be deleted by an admin');
    if (row && !this.mine(principal, row.owner)) {
      if (quiet) return false;
      throw new ApiError(404, 'not_found', 'Unknown voice');
    }
    if (!row && !quiet) throw new ApiError(404, 'not_found', 'Unknown voice');
    for (const ext of ['json', 'wav', 'sung.wav']) rmSync(join(this.dir, `${id}.${ext}`), { force: true });
    rmSync(join(this.dir, id), { recursive: true, force: true });
    rmSync(join(this.dir, 'previews', `${id}.mp3`), { force: true });
    if (row) this.audit(principal, 'voice.delete', id, { type: BLEND_ID.test(id) ? 'blend' : 'clone', name: row.name });
    return Boolean(row);
  }
}

// ---- the speech request -------------------------------------------------------------------------------------------

/** Ranges of the numeric extras; per-engine ones come from SPEECH_PARAMS (`per_engine`). */
const BASE_RANGES: Record<string, [number, number]> = {
  exaggeration: [0, 1.5],
  cfg_weight: [0, 1],
  temperature: [0.05, 1.5],
  top_p: [0.1, 1],
  min_p: [0, 0.5],
  repetition_penalty: [1, 2.5],
  top_k: [1, 100],
  num_beams: [1, 5],
  emotion_alpha: [0, 1],
  pitch: [-8, 8],
  tone: [-1, 1],
  gain: [0.2, 2],
  loudness_lufs: [-30, -10],
};
const INTEGER_PARAMS = ['top_k', 'num_beams'];
/** Which engines a numeric extra does anything on (post-processing ones: all). */
const PARAM_ENGINES: Record<string, readonly VoiceEngine[]> = Object.fromEntries(SPEECH_PARAMS.map((param) => [param.id, param.engines]));
const ENGINES = VOICE_ENGINES.map((engine) => engine.id);
const CHATTERBOXES: VoiceEngine[] = ['chatterbox', 'chatterbox_mtl'];

function rangeOf(key: string, engine: VoiceEngine): [number, number] {
  const own = SPEECH_PARAMS.find((param) => param.id === key)?.per_engine?.[engine];
  return own ? [own.min, own.max] : (BASE_RANGES[key] as [number, number]);
}

/** The pool model that speaks with `engine` (CosyVoice and IndexTTS-2 are workers of their own). */
export function engineModel(engine: VoiceEngine, voiceModel: string, models: Partial<Record<string, string>> = {}): string {
  if (engine === 'cosyvoice' || engine === 'indextts') return models[engine] ?? (engineInfo(engine)?.model as string);
  return voiceModel;
}

export interface SpeechSpecOptions {
  /** IndexTTS-2: the clone named by `emotion_voice`, resolved for the caller. */
  emotionVoice?: ResolvedVoice | null;
  /** stream_format "sse": the worker also sends each part's audio as it is spoken (`stream_pcm`). */
  streamPcm?: boolean;
}

/**
 * `POST /v1/audio/speech` body -> the speech worker's `speech` spec and the job's public parameters. OpenAI fields keep
 * their meaning; Moon-Pie extras are validated here (400 with `param`). Unknown fields are ignored (OpenAI clients
 * send things like `stream_format`, checked by the caller). The engine decides which extras are allowed: a control for
 * another engine is 400 rather than silently ignored, except the Chatterbox dials, which Kokoro keeps for the record.
 */
export function speechSpec(body: Record<string, unknown>, voice: ResolvedVoice | null, seed: number, options: SpeechSpecOptions = {}): { spec: Record<string, unknown>; publicParams: Record<string, unknown>; warnings: string[] } {
  const fail = (message: string, param: string): ApiError => new ApiError(400, 'invalid_request', message, { param });
  const input = body.input as string;
  const given = (key: string): boolean => body[key] !== undefined && body[key] !== null;
  const asked = given('engine') ? String(body.engine) : 'auto';
  if (asked !== 'auto' && !(ENGINES as string[]).includes(asked)) throw fail(`engine must be auto, ${ENGINES.join(', ')}`, 'engine');
  let engine: VoiceEngine = asked === 'auto' ? 'kokoro' : (asked as VoiceEngine);
  if (voice?.type === 'clone') {
    if (asked === 'kokoro') throw fail('A cloned voice is spoken by a cloning engine (chatterbox, chatterbox_mtl, cosyvoice, indextts), not kokoro; leave engine out for chatterbox', 'engine');
    if (asked === 'auto') engine = voice.preferredEngine ?? 'chatterbox';
  }
  if (voice?.type === 'blend' && engine !== 'kokoro') throw fail('A blend is made of Kokoro voices; leave engine out or send "kokoro"', 'engine');
  if (given('mix') && engine !== 'kokoro') throw fail('mix blends Kokoro voices; it needs engine kokoro', 'mix');
  if (engine === 'indextts' && voice?.type !== 'clone') throw fail('IndexTTS-2 speaks only with a cloned voice: send voice as the id of one of your voices (v...)', 'voice');
  const only = (key: string, engines: VoiceEngine[], what: string): void => {
    if (given(key) && !engines.includes(engine)) throw fail(`${key} is ${what}; it does nothing on engine ${engine}`, key);
  };
  only('instruct', ['cosyvoice'], "CosyVoice's style instruction");
  for (const key of ['emotion', 'emotion_text', 'emotion_voice', 'emotion_random']) only(key, ['indextts'], 'an IndexTTS-2 emotion control');

  const spec: Record<string, unknown> = { response_format: body.response_format ?? 'mp3', engine };
  const publicParams: Record<string, unknown> = { input, voice: voice?.id ?? 'af_heart', response_format: spec.response_format, speed: body.speed ?? 1.0, engine };
  if (voice?.name) publicParams.voice_name = voice.name;

  // Preset first: its values are the defaults of what the request leaves out.
  let preset: Record<string, unknown> = {};
  if (given('preset')) {
    const values = presetValues(String(body.preset), engine);
    if (!values) throw fail(`preset must be one of ${EMOTION_PRESETS.map((entry) => entry.id).join(', ')}`, 'preset');
    preset = values;
    publicParams.preset = body.preset;
  }
  const cfgGiven = given('cfg_weight') ? 'cfg_weight' : given('cfg') ? 'cfg' : null;
  for (const key of Object.keys(BASE_RANGES)) {
    const source = key === 'cfg_weight' ? cfgGiven : given(key) ? key : null;
    const value = source ? body[source] : preset[key];
    if (value === undefined) continue;
    const [min, max] = rangeOf(key, engine);
    const integer = INTEGER_PARAMS.includes(key);
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) throw fail(`${source ?? key} must be a ${integer ? 'whole number' : 'number'} from ${min} to ${max}${PARAM_ENGINES[key] ? ` on ${engine}` : ''}`, source ?? key);
    const engines = PARAM_ENGINES[key];
    if (engines && !engines.includes(engine)) {
      if (source) publicParams[key] = value; // kept for the record; this engine has no such parameter
      continue;
    }
    spec[key === 'cfg_weight' ? 'cfg' : key] = value;
    publicParams[key] = value;
  }
  const speed = given('speed') ? body.speed : preset.speed;
  if (speed !== undefined) {
    spec.speed = speed;
    publicParams.speed = speed;
  }
  if (given('pad_ms')) {
    if (typeof body.pad_ms !== 'number' || !Number.isInteger(body.pad_ms) || body.pad_ms < 0 || body.pad_ms > 1500) throw fail('pad_ms must be a whole number from 0 to 1500', 'pad_ms');
    spec.pad_ms = publicParams.pad_ms = body.pad_ms;
  }
  if (given('sample_rate')) {
    if (!(SPEECH_SAMPLE_RATES as readonly unknown[]).includes(body.sample_rate)) throw fail(`sample_rate must be one of ${SPEECH_SAMPLE_RATES.join(', ')}`, 'sample_rate');
    spec.sample_rate = publicParams.sample_rate = body.sample_rate;
  }
  for (const key of ['normalize', 'trim_silence', 'emotion_random']) {
    if (!given(key)) continue;
    if (typeof body[key] !== 'boolean') throw fail(`${key} must be true or false`, key);
    spec[key] = publicParams[key] = body[key];
  }
  if (given('markup') && typeof body.markup !== 'boolean') throw fail('markup must be true or false', 'markup');
  spec.seed = seed;
  publicParams.seed = seed;

  // Engine-specific controls.
  if (engine === 'cosyvoice') {
    const instruct = given('instruct') ? body.instruct : preset.instruct;
    if (instruct !== undefined) {
      if (typeof instruct !== 'string' || instruct.length > 300) throw fail('instruct must be text of at most 300 characters', 'instruct');
      if (instruct.trim()) spec.instruct = publicParams.instruct = instruct.trim();
    }
  }
  if (engine === 'indextts') {
    const emotion = given('emotion') ? body.emotion : preset.emotion;
    if (emotion !== undefined) {
      if (!isRecord(emotion)) throw fail(`emotion must be an object of 0..1 values for ${INDEXTTS_EMOTIONS.join(', ')}`, 'emotion');
      const clean: Record<string, number> = {};
      for (const [label, value] of Object.entries(emotion)) {
        if (!(INDEXTTS_EMOTIONS as readonly string[]).includes(label)) throw fail(`emotion: unknown label ${label}; use ${INDEXTTS_EMOTIONS.join(', ')}`, 'emotion');
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) throw fail(`emotion.${label} must be a number from 0 to 1`, 'emotion');
        if (value > 0) clean[label] = value;
      }
      if (Object.keys(clean).length) spec.emotion = publicParams.emotion = clean;
    }
    if (given('emotion_text')) {
      if (typeof body.emotion_text !== 'string' || body.emotion_text.length > 300) throw fail('emotion_text must be text of at most 300 characters', 'emotion_text');
      if (body.emotion_text.trim()) spec.emotion_text = publicParams.emotion_text = body.emotion_text.trim();
    }
    if (given('emotion_voice')) {
      const other = options.emotionVoice;
      if (!other || other.type !== 'clone' || !other.samplePath) throw fail('emotion_voice must be the id of one of your cloned voices (v...)', 'emotion_voice');
      spec.emotion_sample = { path: other.samplePath };
      publicParams.emotion_voice = other.id;
    }
  }

  // The voice.
  let language = '';
  if (given('language')) {
    if (engine === 'chatterbox_mtl') {
      const code = typeof body.language === 'string' ? body.language.toLowerCase().split(/[-_]/)[0] ?? '' : '';
      if (!(code in CHATTERBOX_MTL_LANGUAGES)) throw fail(`language must be one of ${Object.keys(CHATTERBOX_MTL_LANGUAGES).join(', ')} on chatterbox_mtl`, 'language');
      spec.language_id = publicParams.language = code;
    } else if (engine === 'kokoro') {
      try {
        language = kokoroLanguage(body.language);
      } catch (error) {
        throw fail((error as Error).message, 'language');
      }
    } else publicParams.language = body.language; // the other engines read the language from the text
  }
  if (voice?.type === 'clone') {
    spec.voice = engine === 'kokoro' || CHATTERBOXES.includes(engine) ? 'af_heart' : voice.id;
    spec.sample = { path: voice.samplePath };
    // A voice profile: every kept speech recording (Chatterbox averages the speaker over them; CosyVoice clones
    // zero-shot from the most typical one with its transcript). IndexTTS-2 reads the single reference.
    if (voice.references?.length && engine !== 'indextts') {
      spec.references = voice.references;
      publicParams.references = voice.references.length;
    }
    if (voice.speechAdapter && engine === 'chatterbox' && body.speech_model !== false) {
      spec.speech_adapter = { path: voice.speechAdapter };
      publicParams.speech_model = true;
    }
  } else if (voice?.type === 'blend' || given('mix')) {
    let mix: VoiceMixPart[];
    try {
      mix = voice?.type === 'blend' ? (voice.mix ?? []) : cleanMix(body.mix, 'mix', 1);
    } catch (error) {
      throw fail((error as Error).message, 'mix');
    }
    spec.mix = mix;
    spec.voice = mix[0]?.voice ?? 'af_heart';
    if (!given('mix')) language ||= voice?.language ?? '';
    else publicParams.mix = mix;
  } else {
    if (voice && (engine === 'kokoro' || CHATTERBOXES.includes(engine))) spec.voice = voice.id;
    if (engine === 'kokoro') for (const key of ['voice2', 'blend']) if (given(key)) spec[key] = body[key];
  }
  if (language && engine === 'kokoro') spec.language = publicParams.language = language;
  if (typeof body.instructions === 'string') spec.instructions = body.instructions.slice(0, 4096);
  if (typeof body.model === 'string') spec.model = body.model.slice(0, 120);

  // The markup. Emphasis is real on Kokoro's English pipelines (a stress mark) and on CosyVoice (<strong>); CosyVoice
  // also keeps its vocal tags.
  const warnings: string[] = [];
  spec.input = input;
  if (body.markup !== false) {
    const lang = language || String(spec.voice ?? 'a')[0];
    const mode = engine === 'kokoro' && (lang === 'a' || lang === 'b') ? 'kokoro-en' : engine === 'cosyvoice' ? 'cosyvoice' : 'strip';
    const parsed = parseSpeechMarkup(input, mode, engine === 'cosyvoice' ? COSYVOICE_TAGS : []);
    warnings.push(...parsed.warnings);
    if (parsed.segments) {
      if (!/[\p{L}\p{N}]/u.test(parsed.plain)) throw fail('input has nothing to say once the markup tags are taken out', 'input');
      spec.input = parsed.plain.slice(0, 4096);
      spec.segments = parsed.segments;
    }
  } else publicParams.markup = false;
  // Every speech worker (voice, CosyVoice, IndexTTS-2) runs the voice worker's speech op, which can stream its parts.
  if (options.streamPcm) {
    spec.stream_pcm = true;
    publicParams.stream_format = 'sse';
  }
  return { spec, publicParams, warnings };
}

// ---- routes -------------------------------------------------------------------------------------------------------

/** Find a speech or sound job's audio file. */
function jobAudio(api: Api, record: JobRecord): { path: string; inputFormat: string[] } | null {
  for (const name of ['speech.wav', 'speech.flac', 'speech.mp3', 'speech.opus', 'speech.aac', 'audio.wav', 'speech.pcm']) {
    const file = api.jobs.file(record, name);
    if (file) return { path: file, inputFormat: name.endsWith('.pcm') ? ['-f', 's16le', '-ar', String(record.params.result.sample_rate ?? SR), '-ac', '1'] : [] };
  }
  return null;
}

/**
 * `/v1/audio/voices/*` (scope `voice`). `GET /v1/audio/voices` itself (the OpenAI-style list) stays in `Api`; it
 * gains `library` and the studio's tables from `catalog()`.
 */
export function voiceRoutes(api: Api, library: () => VoiceLibrary, callAudio: (principal: Principal, session: string) => Buffer, profiles?: () => VoiceProfiles): RouteDef[] {
  const routes: RouteDef[] = [];
  const add = (method: RouteDef['method'], path: string, handler: (rc: RouteContext, principal: Principal) => unknown, options: { bodyLimit?: number } = {}): void => {
    routes.push({ method, path, profiles: API_PROFILES, auth: { scope: 'voice' }, dialect: 'moonpie', bodyLimit: options.bodyLimit, handler: (rc) => handler(rc, rc.principal as Principal) });
  };
  const param = (rc: RouteContext): string => (rc.req.params as Record<string, string | undefined>).id ?? '';
  const input = (rc: RouteContext): Record<string, unknown> => {
    const raw = rc.req.body;
    if (Buffer.isBuffer(raw)) return bodyObject(raw, rc.req.headers['content-type']);
    return isRecord(raw) ? raw : {};
  };

  add('POST', '/v1/audio/voices', async (rc, who) => {
    refuseInIncognito(rc, 'A saved voice');
    const body = input(rc);
    const lib = library();
    const max = lib.limits().max_upload_bytes;
    const name = cleanText(body.name, 'name', 60);
    if (!name) throw bad('name is required', 'name');
    const common = { name, description: cleanText(body.description, 'description', 280), language: cleanText(body.language, 'language', 40), tags: cleanTags(body.tags), consent: body.consent === true || body.consent === 'true' };
    if (!common.consent) throw bad('Confirm that you have the right to use this voice (consent: true)', 'consent');
    let made;
    if (isRecord(body.from_job)) {
      const from = body.from_job;
      const record = api.job(who, String(from.job_id ?? ''), ['voice', 'sound'], 'Unknown job id');
      if (record.state !== 'succeeded') throw new ApiError(409, 'conflict', 'That job has no finished audio');
      const audio = jobAudio(api, record);
      if (!audio) throw new ApiError(409, 'conflict', 'That job has no audio file');
      const start = from.start === undefined || from.start === null ? 0 : Number(from.start);
      const end = from.end === undefined || from.end === null ? null : Number(from.end);
      if (!Number.isFinite(start) || start < 0 || (end !== null && (!Number.isFinite(end) || end <= start))) throw bad('from_job: start and end are seconds, end after start', 'from_job');
      made = await lib.clone(who, { ...common, bytes: readFileSync(audio.path), inputFormat: audio.inputFormat, source: 'job', clip: { start, end } });
    } else if (isRecord(body.from_call)) {
      const session = String(body.from_call.session ?? '');
      made = await lib.clone(who, { ...common, bytes: callAudio(who, session), inputFormat: ['-f', 's16le', '-ar', '16000', '-ac', '1'], source: 'call' });
    } else {
      const audio = body.audio ?? body.file;
      if (audio === undefined || audio === null || audio === '') throw bad('Send the recording as audio (base64 or a data: URL), as multipart field "file", or name from_job / from_call', 'audio');
      // Typed by its first bytes in clone(), which refuses anything but audio and video before ffmpeg sees it.
      const blob = decodeBlob(audio, { label: 'The recording', maxBytes: max, tooLargeStatus: 413, raw: true });
      const source = body.source === 'recording' ? 'recording' : 'upload';
      made = await lib.clone(who, { ...common, bytes: blob.bytes, source });
    }
    rc.reply.code(201);
    return made;
  }, { bodyLimit: 64 * MIB });
  if (profiles) {
    const sid = (rc: RouteContext): string => (rc.req.params as Record<string, string | undefined>).sid ?? '';
    // Voice profiles (voice-profiles.ts): many recordings per voice, checked one by one.
    add('GET', '/v1/audio/voices/guide', () => profiles().guide());
    // Reading scripts written by a chat model for the guided recorder (training/voice-scripts.ts).
    add('POST', '/v1/audio/voices/scripts', (rc, who) => {
      const controller = new AbortController();
      rc.reply.raw.once('close', () => controller.abort());
      return voiceScript(api.ctx, who, input(rc), controller.signal);
    });
    add('POST', '/v1/audio/voices/profiles', (rc, who) => {
      refuseInIncognito(rc, 'A saved voice');
      const body = input(rc);
      const name = cleanText(body.name, 'name', 60);
      if (!name) throw bad('name is required', 'name');
      const consent = body.consent === true || body.consent === 'true';
      const row = profiles().create(who, { name, description: cleanText(body.description, 'description', 280), language: cleanText(body.language, 'language', 40), tags: cleanTags(body.tags), consent });
      rc.reply.code(201);
      return profiles().profile(who, row.id);
    });
    add('GET', '/v1/audio/voices/:id/profile', (rc, who) => profiles().profile(who, param(rc)));
    add('POST', '/v1/audio/voices/:id/samples', async (rc, who) => {
      const made = await profiles().addSample(rc, who, param(rc), input(rc));
      rc.reply.code(201);
      return made;
    }, { bodyLimit: 64 * MIB });
    add('GET', '/v1/audio/voices/:id/samples/:sid/audio', (rc, who) => sendFile(rc, profiles().sampleAudio(who, param(rc), sid(rc)), { mime: 'audio/wav', cacheControl: 'private, max-age=300' }));
    add('PATCH', '/v1/audio/voices/:id/samples/:sid', (rc, who) => profiles().updateSample(who, param(rc), sid(rc), input(rc)));
    add('DELETE', '/v1/audio/voices/:id/samples/:sid', async (rc, who) => {
      await profiles().removeSample(who, param(rc), sid(rc));
      return { id: sid(rc), object: 'voice.sample', deleted: true };
    });
    add('POST', '/v1/audio/voices/:id/train', async (rc, who) => {
      const job = await profiles().train(rc, who, param(rc), input(rc));
      rc.reply.code(202);
      const view = profiles().profile(who, param(rc));
      return { job_id: job.id, status: job.state, voice: param(rc), model: job.params.meta.logical_op === 'voice_train_speech' ? view.speech_model : view.model };
    });
    add('DELETE', '/v1/audio/voices/:id/model', async (rc, who) => {
      const target = (rc.req.query as Record<string, string | undefined>).target === 'speech' ? 'speech' : 'singing';
      await profiles().removeModel(who, param(rc), target);
      return { id: param(rc), object: 'voice.model', deleted: true };
    });
  }
  add('POST', '/v1/audio/voices/blends', (rc, who) => {
    refuseInIncognito(rc, 'A saved voice blend');
    rc.reply.code(201);
    return library().blend(who, input(rc));
  });
  add('GET', '/v1/audio/voices/:id', (rc, who) => library().get(who, param(rc)));
  add('PATCH', '/v1/audio/voices/:id', (rc, who) => library().update(who, param(rc), input(rc)));
  add('DELETE', '/v1/audio/voices/:id', (rc, who) => {
    library().remove(who, param(rc));
    return { id: param(rc), object: 'voice', deleted: true };
  });
  add('GET', '/v1/audio/voices/:id/sample', (rc, who) => {
    const lib = library();
    const entry = lib.get(who, param(rc));
    const path = entry.type === 'clone' ? lib.samplePath(who, entry.id) : null;
    if (!path) throw new ApiError(404, 'not_found', 'A blend has no recorded sample; play its preview');
    return sendFile(rc, path, { mime: 'audio/wav', cacheControl: 'private, max-age=300', filename: `${entry.name}.wav` });
  });
  add('GET', '/v1/audio/voices/:id/preview', async (rc, who) => {
    const lib = library();
    const id = param(rc);
    // A clone previews as its own reference recording: no GPU needed.
    if (/^v[0-9a-f]{8}$/.test(id)) {
      const path = lib.samplePath(who, id);
      if (!path) throw new ApiError(404, 'not_found', 'Unknown voice');
      return sendFile(rc, path, { mime: 'audio/wav', cacheControl: 'private, max-age=300' });
    }
    let body: Record<string, unknown>;
    let key: string;
    if (/^b[0-9a-f]{8}$/.test(id)) {
      const entry = lib.get(who, id);
      body = { input: PREVIEW_TEXT, voice: id, response_format: 'mp3', seed: 1 };
      key = `${id}-${createHash('sha1').update(JSON.stringify([entry.mix, entry.language])).digest('hex').slice(0, 10)}`;
    } else {
      const known = new Set<string>();
      const listed = (await api.speechVoicesList(who)).data as { id: string; alias_of?: string }[];
      for (const row of listed) if (!row.alias_of) known.add(row.id);
      if (!known.has(id)) throw new ApiError(404, 'not_found', `Unknown voice ${id}`);
      body = { input: PREVIEW_TEXT, voice: id, response_format: 'mp3', seed: 1 };
      key = id;
    }
    const dir = join(lib.dir, 'previews');
    const file = join(dir, `${key}.mp3`);
    if (!existsSync(file)) {
      const done = await api.speak(rc, who, body);
      const made = done ? api.jobs.file(done, 'speech.mp3') : null;
      if (!done || !made) throw new ApiError(502, 'upstream_error', 'The preview could not be made');
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, readFileSync(made), { mode: 0o640 });
      if (!api.jobs.isActive(done.id)) api.jobs.remove(done);
    }
    return sendFile(rc, file, { mime: mimeFor('x.mp3'), cacheControl: 'private, max-age=3600' });
  });
  return routes;
}

/** The studio's tables, added to `GET /v1/audio/voices`. */
export function catalog(library: VoiceLibrary | null, principal: Principal | null): Record<string, unknown> {
  return {
    library: library ? library.list(principal) : [],
    limits: (library ?? new VoiceLibrary(null as unknown as AppContext, '')).limits(),
    presets: EMOTION_PRESETS,
    params: SPEECH_PARAMS,
    languages: KOKORO_LANGUAGES,
    sample_rates: [...SPEECH_SAMPLE_RATES],
  };
}
