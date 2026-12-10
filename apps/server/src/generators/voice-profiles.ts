import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  VOICE_GUIDE,
  VOICE_SAMPLE_KINDS,
  VOICE_SAMPLE_TASKS,
  computeVoiceRange,
  type VoiceModelInfo,
  type VoicePitch,
  type VoiceProfile,
  type VoiceProfileLimits,
  type VoiceProfileSummary,
  type VoiceRange,
  type VoiceSample,
  type VoiceSampleKind,
  type VoiceSampleQuality,
  type VoiceSampleTask,
} from '@moonpie/shared';
import { SPEECH_TRAIN_MIN_SECONDS, VOICE_TRAIN_TARGETS } from '@moonpie/shared';
import { isAdmin, principalActor, type Principal } from '../auth/principal.js';
import { ApiError } from '../http/errors.js';
import { refuseInIncognito } from '../incognito.js';
import type { RouteContext } from '../http/registry.js';
import { isRecord, nowS, writeFileAtomic } from '../util/misc.js';
import type { Api } from './api.js';
import type { JobRecord } from './jobs.js';
import { ffmpeg } from './media.js';
import { decodeBlob, ffmpegInputFormat } from './uploads.js';
import type { VoiceLibrary, VoiceRow } from './voices.js';

/**
 * Voice profiles (docs/VOICE-PROFILES.md): a cloned voice (`v…`, the same id the avatar and every speech route use)
 * made of many recordings. Each recording is checked and cleaned by the voice worker (op `check_sample`: noise,
 * clipping, length, transcript, pitch), and the person chooses which ones to keep. From the kept ones the profile
 * builds:
 *
 * - `<id>.wav`: the best speech, joined up to `reference_seconds` (what single-reference engines, the avatar and the
 *   old `/sample` route read), and the list of speech references for multi-reference cloning (`speechReferences`);
 * - `<id>.sung.wav`: the best singing, up to 25 s (Seed-VC's prompt when a song is sung in this voice), and the
 *   sung clips whose mean speaker style the singing uses;
 * - the singing range (lowest and highest note, tessitura) from the sung samples, the speech as a fallback;
 * - optionally a voice model fine-tuned on the kept recordings (Seed-VC, op `finetune` of the music-voice worker),
 *   used when songs are sung in the voice.
 *
 * Files: `<voices dir>/<id>/samples/<sid>.wav`, `<id>/model/voice_model.pth`; the sample list lives in the voice's
 * JSON row (`profile`).
 */

const SAMPLE_ID = /^s[0-9a-f]{8}$/;
const MIB = 1024 * 1024;
/** Seed-VC reads at most 25 s of its reference (and a long prompt shortens every diffusion window). */
const SUNG_REFERENCE_SECONDS = 25;
/** Multi-reference speech: at most this many clips and seconds go to the engine. */
const MAX_REFERENCES = 40;
const MAX_REFERENCE_TOTAL_SECONDS = 300;
/** How long a sample check may take, queue included (the voice worker may have to load first). */
const CHECK_TIMEOUT_MS = 300_000;
export const VOICE_TRAIN_MODEL = 'music-voice';
/** The speech model (a LoRA on Chatterbox's T3) trains on the voice worker itself (op `finetune_speech`). */
export const SPEECH_TRAIN_MODEL = 'voice';
/** Where a voice's speech model lives (`<voices>/<id>/speech/`). */
export const SPEECH_ADAPTER_FILE = 'speech_adapter.safetensors';
export function speechAdapterPath(dir: string, voiceId: string): string {
  return join(dir, voiceId, 'speech', SPEECH_ADAPTER_FILE);
}

export interface StoredSample {
  id: string;
  kind: VoiceSampleKind;
  task: VoiceSampleTask;
  keep: boolean;
  seconds: number;
  sample_rate: number;
  transcript: string | null;
  language: string | null;
  expected_text: string | null;
  wer: number | null;
  status: 'ready' | 'unchecked';
  quality: VoiceSampleQuality | null;
  pitch: VoicePitch | null;
  source: VoiceSample['source'];
  created_at: number;
}

export interface StoredModel {
  state: VoiceModelInfo['state'];
  job_id: string | null;
  trained_at: number | null;
  steps: number | null;
  audio_seconds: number | null;
  samples: number | null;
  sample_ids: string[];
  error: string | null;
  use: 'all' | 'singing' | 'speech';
}

export interface StoredProfile {
  samples: StoredSample[];
  model?: StoredModel;
  /** The speech model (Chatterbox LoRA on the kept speech, docs/VOICE-PROFILES.md "Speech voice models"). */
  speech_model?: StoredModel;
}

export interface VoiceProfileSettings {
  max_samples: number;
  samples_per_hour: number;
  train_min_seconds: number;
  train_steps: number | null;
  reference_seconds: number;
  max_upload_mb: number;
  speech_engine: 'auto' | 'chatterbox';
}

export const VOICE_PROFILE_DEFAULTS: VoiceProfileSettings = { max_samples: 60, samples_per_hour: 120, train_min_seconds: 60, train_steps: null, reference_seconds: 20, max_upload_mb: 40, speech_engine: 'auto' };

/** What a song needs to be sung in a voice of the library. */
export interface SingerVoice {
  id: string;
  name: string;
  /** Seed-VC's prompt: the sung reference, else the speech reference. */
  samplePath: string;
  /** Sung clips whose mean speaker style is used (empty: the prompt's own). */
  stylePaths?: string[];
  /** A voice model trained on the person's recordings. */
  checkpointPath?: string | null;
  /** The singer's range, to move the song into it. */
  range?: Pick<VoiceRange, 'lowest_midi' | 'highest_midi' | 'center_midi' | 'voice_type' | 'estimated'> | null;
  /** `singing`: the voice has sung samples; `speech`: it sings from speech only. */
  from?: 'singing' | 'speech';
}

const bad = (message: string, param?: string): ApiError => new ApiError(422, 'invalid_request', message, param ? { param } : {});

// ---- pure helpers (exported for the tests) --------------------------------------------------------------------------

/**
 * A song request for a voice with a measured range: `voice_range` (the engine's singer words) and `vocal` (female /
 * male) follow the voice when the request left them on auto. Low voices are asked for as male vocals and high ones as
 * female, which is what the song engines key their singers by.
 */
export function singerHints(body: Record<string, unknown>, voiceType: string | null): Record<string, unknown> {
  if (!voiceType) return body;
  const out = { ...body };
  if (out.voice_range === undefined || out.voice_range === null || out.voice_range === '' || out.voice_range === 'auto') out.voice_range = voiceType;
  if (out.vocal === undefined || out.vocal === null || out.vocal === '' || out.vocal === 'auto') out.vocal = voiceType === 'alto' || voiceType === 'soprano' ? 'female' : 'male';
  return out;
}

/** Rank of a sample as a reference: quality first, then length (a few seconds is enough, very short clips lose). */
export function referenceRank(sample: Pick<StoredSample, 'quality' | 'seconds' | 'status'>): number {
  const score = sample.quality?.score ?? (sample.status === 'unchecked' ? 0.6 : 0.5);
  const length = Math.min(sample.seconds, 12) / 12;
  return score + 0.25 * length;
}

/** Kept speech samples, best first. */
export function rankedSpeech(samples: StoredSample[]): StoredSample[] {
  return samples.filter((s) => s.keep && s.kind === 'speech').sort((a, b) => referenceRank(b) - referenceRank(a));
}

/** Kept sung samples, best first: songs before held notes before scales (a prompt should sound like singing a song). */
export function rankedSinging(samples: StoredSample[]): StoredSample[] {
  const taskWeight = (t: VoiceSampleTask): number => (t === 'verse' || t === 'upload' || t === 'free' ? 0.3 : t === 'sustain' ? 0.15 : 0);
  return samples.filter((s) => s.keep && s.kind === 'singing').sort((a, b) => referenceRank(b) + taskWeight(b.task) - (referenceRank(a) + taskWeight(a.task)));
}

function seconds(samples: StoredSample[], kind: VoiceSampleKind): number {
  return Math.round(samples.filter((s) => s.keep && s.kind === kind).reduce((sum, s) => sum + s.seconds, 0) * 10) / 10;
}

export function sampleFile(dir: string, voiceId: string, sampleId: string): string {
  return join(dir, voiceId, 'samples', `${sampleId}.wav`);
}

/** A voice profile's kept speech recordings for the speech engines, best first (at most 40 clips / 300 s). */
export function speechReferences(dir: string, row: VoiceRow): { path: string; text: string | null }[] {
  const out: { path: string; text: string | null }[] = [];
  let total = 0;
  for (const sample of rankedSpeech(row.profile?.samples ?? [])) {
    const path = sampleFile(dir, row.id, sample.id);
    if (!existsSync(path)) continue;
    out.push({ path, text: sample.transcript || sample.expected_text || null });
    total += sample.seconds;
    if (out.length >= MAX_REFERENCES || total >= MAX_REFERENCE_TOTAL_SECONDS) break;
  }
  return out;
}

export function rangeOf(profile: StoredProfile): VoiceRange | null {
  return computeVoiceRange(profile.samples.map((s) => ({ kind: s.kind, keep: s.keep, seconds: s.seconds, pitch: s.pitch })));
}

function modelInfo(profile: StoredProfile, target: 'singing' | 'speech' = 'singing'): VoiceModelInfo {
  const m = target === 'speech' ? profile.speech_model : profile.model;
  if (!m) return { state: 'none', job_id: null, trained_at: null, steps: null, audio_seconds: null, samples: null, stale: false, error: null, used_for: [] };
  const kept = new Set(profile.samples.filter((s) => s.keep && (target === 'singing' || s.kind === 'speech')).map((s) => s.id));
  const trained = new Set(m.sample_ids);
  const stale = m.state === 'ready' && (kept.size !== trained.size || [...kept].some((id) => !trained.has(id)));
  return { state: m.state, job_id: m.job_id, trained_at: m.trained_at, steps: m.steps, audio_seconds: m.audio_seconds, samples: m.samples, stale, error: m.error, used_for: m.state === 'ready' ? [target] : [] };
}

export function profileSummary(profile: StoredProfile, sings: boolean): VoiceProfileSummary {
  const range = rangeOf(profile);
  return {
    samples: profile.samples.length,
    kept: profile.samples.filter((s) => s.keep).length,
    speech_seconds: seconds(profile.samples, 'speech'),
    singing_seconds: seconds(profile.samples, 'singing'),
    sings,
    range: range ? { lowest_note: range.lowest_note, highest_note: range.highest_note, tessitura_low_note: range.tessitura_low_note, tessitura_high_note: range.tessitura_high_note, voice_type: range.voice_type, estimated: range.estimated } : null,
    model: profile.model?.state ?? 'none',
    speech_model: profile.speech_model?.state ?? 'none',
  };
}

/** How good the profile is for speech and singing, and what would improve it (docs/VOICE-PROFILES.md, "Readiness"). */
export function readiness(profile: StoredProfile, settings: VoiceProfileSettings, canTrainHere: boolean): VoiceProfile['readiness'] {
  const speech = seconds(profile.samples, 'speech');
  const singing = seconds(profile.samples, 'singing');
  const model = profile.model?.state === 'ready';
  const advice: string[] = [];
  const speechLevel: VoiceProfile['readiness']['speech'] = speech <= 0 ? 'none' : speech < 20 ? 'basic' : speech < 60 ? 'good' : 'great';
  if (speech <= 0) advice.push('Add a few spoken recordings (the guided session has sentences to read): the voice cannot speak without them.');
  else if (speech < 20) advice.push(`Speech: ${speech.toFixed(0)} s kept. Reading the guided sentences (20 to 60 s in all) makes the clone steadier.`);
  else if (speech < 60) advice.push(`Speech: ${speech.toFixed(0)} s kept. A minute or more, in several recordings with different moods, captures the voice best.`);
  let singLevel: VoiceProfile['readiness']['singing'];
  if (singing <= 0) {
    singLevel = speech > 0 ? 'from_speech' : 'none';
    advice.push('Singing: no sung recordings yet, so songs are sung from your speaking voice and the range is guessed. Sing the scale, held notes and a verse for a real range and a closer singing voice.');
  } else {
    singLevel = singing < 30 ? 'basic' : model || singing >= 90 ? 'great' : 'good';
    if (singing < 30) advice.push(`Singing: ${singing.toFixed(0)} s kept. Sing a scale from low to high and a verse (30 s or more) to measure the range well.`);
  }
  const kept = speech + singing;
  const canTrain = canTrainHere && kept >= settings.train_min_seconds;
  if (!model && canTrainHere && singing > 0) {
    if (kept >= settings.train_min_seconds) advice.push('Train a voice model on your recordings: songs sung in this voice then match it much more closely.');
    else advice.push(`A voice model can be trained once ${settings.train_min_seconds} s are kept (now ${kept.toFixed(0)} s).`);
  }
  if (model && modelInfo(profile).stale) advice.push('Recordings changed since the voice model was trained: train it again to include them.');
  return { speech: speechLevel, singing: singLevel, can_train: canTrain, advice };
}

function cleanTask(value: unknown, kind: VoiceSampleKind): VoiceSampleTask {
  if (value === undefined || value === null || value === '') return kind === 'singing' ? 'verse' : 'free';
  if (typeof value !== 'string' || !(VOICE_SAMPLE_TASKS as readonly string[]).includes(value) || value === 'legacy') throw bad(`task must be one of ${VOICE_SAMPLE_TASKS.filter((t) => t !== 'legacy').join(', ')}`, 'task');
  return value as VoiceSampleTask;
}

function cleanKind(value: unknown): VoiceSampleKind {
  if (value === undefined || value === null || value === '') return 'speech';
  if (typeof value !== 'string' || !(VOICE_SAMPLE_KINDS as readonly string[]).includes(value)) throw bad('kind must be speech or singing', 'kind');
  return value as VoiceSampleKind;
}

/** The worker's `check_sample` result -> the stored sample's measured fields (unknown shapes are dropped). */
export function fromCheck(result: Record<string, unknown>): Pick<StoredSample, 'seconds' | 'sample_rate' | 'transcript' | 'language' | 'wer' | 'quality' | 'pitch'> {
  const num = (v: unknown, fallback = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
  const quality = isRecord(result.quality) ? (result.quality as unknown as VoiceSampleQuality) : null;
  let pitch: VoicePitch | null = null;
  if (isRecord(result.pitch) && Array.isArray(result.pitch.histogram)) {
    pitch = {
      median_hz: num(result.pitch.median_hz),
      low_hz: num(result.pitch.low_hz),
      high_hz: num(result.pitch.high_hz),
      histogram: (result.pitch.histogram as unknown[]).filter((e): e is [number, number] => Array.isArray(e) && e.length === 2 && typeof e[0] === 'number' && typeof e[1] === 'number'),
    };
  }
  return {
    seconds: num(result.seconds),
    sample_rate: num(result.sample_rate, 24000),
    transcript: typeof result.transcript === 'string' ? result.transcript : null,
    language: typeof result.language === 'string' ? result.language : null,
    wer: typeof result.wer === 'number' ? result.wer : null,
    quality,
    pitch,
  };
}

/** Kept unless a check found a problem that makes it a poor reference. */
export function keepByDefault(quality: VoiceSampleQuality | null): boolean {
  return !(quality?.issues ?? []).some((i) => i.level === 'bad');
}

// ---- the service ----------------------------------------------------------------------------------------------------

export class VoiceProfiles {
  /** Sample uploads per owner in the last hour (in memory). */
  private readonly added = new Map<string, number[]>();
  /** One change at a time per voice (the sample list is one JSON file). */
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(
    private readonly api: Api,
    private readonly library: () => VoiceLibrary,
    private readonly settingsOf: () => VoiceProfileSettings = () => VOICE_PROFILE_DEFAULTS,
  ) {}

  private get dir(): string {
    return this.library().dir;
  }

  limits(): VoiceProfileLimits {
    const s = this.settingsOf();
    return { max_samples: s.max_samples, sample_max_seconds: 120, sample_min_seconds: 2, train_min_seconds: s.train_min_seconds, reference_seconds: s.reference_seconds };
  }

  private async locked<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(id) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.catch(() => undefined);
    this.locks.set(id, tail);
    try {
      return await run;
    } finally {
      if (this.locks.get(id) === tail) this.locks.delete(id);
    }
  }

  /** A clone the caller owns (or an admin), as a profile: a single-clip clone becomes one with its clip as a sample. */
  private editable(principal: Principal | null, id: string): VoiceRow {
    const lib = this.library();
    const row = lib.own(principal, id);
    if (!/^v[0-9a-f]{8}$/.test(id)) throw bad('Only a cloned voice has recordings (a blend is made of built-in voices)', 'id');
    if (row.owner === undefined && principal && !isAdmin(principal)) throw new ApiError(403, 'forbidden', 'A shared voice can only be changed by an admin');
    if (!row.profile) {
      row.profile = { samples: [] };
      const wav = join(this.dir, `${id}.wav`);
      if (existsSync(wav)) {
        // The recording the voice was made from becomes its first sample (copied: the reference stays as it was).
        const sid = `s${randomBytes(4).toString('hex')}`;
        mkdirSync(join(this.dir, id, 'samples'), { recursive: true });
        copyFileSync(wav, sampleFile(this.dir, id, sid));
        row.profile.samples.push({ id: sid, kind: 'speech', task: 'legacy', keep: true, seconds: row.seconds ?? lib.wavSeconds(wav), sample_rate: 24000, transcript: null, language: null, expected_text: null, wer: null, status: 'unchecked', quality: null, pitch: null, source: 'legacy', created_at: row.created_at ?? nowS() });
      }
      lib.write(row);
    }
    return row;
  }

  // ---- reading ------------------------------------------------------------------------------------------------

  profile(principal: Principal | null, id: string): VoiceProfile {
    const lib = this.library();
    const row = lib.own(principal, id);
    if (!/^v[0-9a-f]{8}$/.test(id)) throw bad('Only a cloned voice has a profile', 'id');
    this.reconcileTraining(row);
    const profile: StoredProfile = row.profile ?? { samples: [] };
    if (!row.profile && existsSync(join(this.dir, `${id}.wav`))) {
      // Not migrated yet: show the single recording without changing anything.
      profile.samples = [{ id: 'legacy', kind: 'speech', task: 'legacy', keep: true, seconds: row.seconds ?? lib.wavSeconds(join(this.dir, `${id}.wav`)), sample_rate: 24000, transcript: null, language: null, expected_text: null, wer: null, status: 'unchecked', quality: null, pitch: null, source: 'legacy', created_at: row.created_at ?? 0 }];
    }
    const base = `/v1/audio/voices/${id}/samples`;
    const samples: VoiceSample[] = profile.samples.map((s) => ({
      id: s.id,
      kind: s.kind,
      task: s.task,
      keep: s.keep,
      seconds: s.seconds,
      transcript: s.transcript,
      language: s.language,
      expected_text: s.expected_text,
      wer: s.wer,
      status: s.status,
      quality: s.quality,
      pitch: s.pitch,
      source: s.source,
      created_at: s.created_at,
      audio_url: s.id === 'legacy' ? `/v1/audio/voices/${id}/sample` : `${base}/${s.id}/audio`,
    }));
    return {
      id,
      name: row.name,
      samples,
      speech_seconds: seconds(profile.samples, 'speech'),
      singing_seconds: seconds(profile.samples, 'singing'),
      range: rangeOf(profile),
      references: { speech: rankedSpeech(profile.samples).map((s) => s.id), singing: rankedSinging(profile.samples).map((s) => s.id) },
      model: modelInfo(profile),
      speech_model: modelInfo(profile, 'speech'),
      readiness: readiness(profile, this.settingsOf(), this.api.pool.hasGenerator(VOICE_TRAIN_MODEL)),
      limits: this.limits(),
    };
  }

  guide(): { steps: typeof VOICE_GUIDE; limits: VoiceProfileLimits } {
    return { steps: VOICE_GUIDE, limits: this.limits() };
  }

  sampleAudio(principal: Principal | null, id: string, sid: string): string {
    const row = this.library().own(principal, id);
    if (!SAMPLE_ID.test(sid) || !row.profile?.samples.some((s) => s.id === sid)) throw new ApiError(404, 'not_found', 'Unknown sample');
    const path = sampleFile(this.dir, id, sid);
    if (!existsSync(path)) throw new ApiError(404, 'not_found', 'The sample has no audio any more');
    return path;
  }

  // ---- making -------------------------------------------------------------------------------------------------

  /** `POST /v1/audio/voices/profiles`: an empty profile (name and consent first, recordings after). */
  create(principal: Principal | null, input: { name: string; description: string; language: string; tags: string[]; consent: boolean }): VoiceRow {
    if (input.consent !== true) throw bad('Confirm that you have the right to use this voice (consent: true)', 'consent');
    const lib = this.library();
    const owner = lib.admit(principal);
    const now = nowS();
    const row: VoiceRow = {
      id: `v${randomBytes(4).toString('hex')}`,
      name: input.name,
      ...(principal ? { owner } : {}),
      type: 'clone',
      description: input.description,
      language: input.language,
      tags: input.tags,
      created_at: now,
      updated_at: now,
      seconds: 0,
      source: 'recording',
      consent: { given: true, at: now, by: principal ? principalActor(principal) : null },
      profile: { samples: [] },
    };
    lib.write(row);
    lib.madeOne(owner);
    lib.audit(principal, 'voice.create', row.id, { type: 'profile', name: row.name, consent: true });
    return row;
  }

  private admitSample(principal: Principal | null, row: VoiceRow): string {
    const settings = this.settingsOf();
    if ((row.profile?.samples.length ?? 0) >= settings.max_samples) throw new ApiError(409, 'conflict', `This voice has ${row.profile?.samples.length} recordings, the most one voice may keep (${settings.max_samples}). Delete some first.`);
    const owner = principal ? principalActor(principal) : 'anonymous';
    const now = nowS();
    const recent = (this.added.get(owner) ?? []).filter((t) => now - t < 3600);
    if (recent.length >= settings.samples_per_hour) throw new ApiError(429, 'rate_limited', `At most ${settings.samples_per_hour} recordings an hour; try again later`, { retryAfterS: 600 });
    recent.push(now);
    this.added.set(owner, recent);
    return owner;
  }

  /** `POST /v1/audio/voices/{id}/samples`: check, clean and keep one recording. */
  async addSample(rc: RouteContext, principal: Principal, id: string, body: Record<string, unknown>): Promise<VoiceSample & { warnings: string[] }> {
    refuseInIncognito(rc, 'A voice recording');
    const kind = cleanKind(body.kind);
    const task = cleanTask(body.task, kind);
    const denoise = body.denoise === undefined || body.denoise === null ? 'auto' : String(body.denoise);
    if (!['auto', 'on', 'off'].includes(denoise)) throw bad('denoise must be auto, on or off', 'denoise');
    const expected = body.expected_text === undefined || body.expected_text === null ? null : String(body.expected_text).replace(/\s+/g, ' ').trim().slice(0, 2000) || null;
    // The recording: an upload, or a stretch of one of the caller's speech or sound jobs.
    let bytes: Buffer;
    let clip: { start: number | null; end: number | null } = { start: null, end: null };
    let source: VoiceSample['source'];
    if (isRecord(body.from_job)) {
      const from = body.from_job;
      const record = this.api.job(principal, String(from.job_id ?? ''), ['voice', 'sound', 'music'], 'Unknown job id');
      if (record.state !== 'succeeded') throw new ApiError(409, 'conflict', 'That job has no finished audio');
      const file = ['speech.wav', 'speech.flac', 'speech.mp3', 'audio.wav', 'vocals.wav'].map((n) => this.api.jobs.file(record, n)).find(Boolean);
      if (!file) throw new ApiError(409, 'conflict', 'That job has no audio file');
      const start = from.start === undefined || from.start === null ? null : Number(from.start);
      const end = from.end === undefined || from.end === null ? null : Number(from.end);
      if ((start !== null && (!Number.isFinite(start) || start < 0)) || (end !== null && (!Number.isFinite(end) || end <= (start ?? 0)))) throw bad('from_job: start and end are seconds, end after start', 'from_job');
      bytes = readFileSync(file);
      clip = { start, end };
      source = 'job';
    } else {
      const audio = body.audio ?? body.file;
      if (audio === undefined || audio === null || audio === '') throw bad('Send the recording as audio (base64 or a data: URL), as multipart field "file", or name from_job', 'audio');
      bytes = decodeBlob(audio, { label: 'The recording', maxBytes: this.settingsOf().max_upload_mb * MIB, tooLargeStatus: 413, raw: true }).bytes;
      source = body.source === 'recording' ? 'recording' : 'upload';
    }
    const inputFormat = ffmpegInputFormat(bytes, ['audio', 'video']);
    if (!inputFormat) throw bad('That file could not be read as audio. Send WAV, MP3, M4A, OGG, WebM or FLAC.', 'audio');
    return this.locked(id, async () => {
      const row = this.editable(principal, id);
      this.admitSample(principal, row);
      const sid = `s${randomBytes(4).toString('hex')}`;
      const folder = join(this.dir, id, 'samples');
      mkdirSync(folder, { recursive: true });
      const incoming = join(folder, `${sid}.incoming`);
      writeFileSync(incoming, bytes, { mode: 0o640 });
      let measured: ReturnType<typeof fromCheck>;
      let status: StoredSample['status'] = 'ready';
      try {
        const checked = await this.check(rc, principal, { path: incoming, kind, denoise, expected, clip });
        if (checked) {
          measured = fromCheck(checked.result);
          renameSync(checked.file, sampleFile(this.dir, id, sid));
        } else {
          measured = await this.cleanHere(incoming, inputFormat, kind, sampleFile(this.dir, id, sid), clip);
          status = 'unchecked';
        }
      } finally {
        rmSync(incoming, { force: true });
      }
      const warnings: string[] = [];
      if (measured.seconds < 2) {
        rmSync(sampleFile(this.dir, id, sid), { force: true });
        throw bad(`That recording holds ${measured.seconds.toFixed(1)} s of sound once the silence is cut; record at least 2 s.`, 'audio');
      }
      if (status === 'unchecked') warnings.push('The voice worker is not available, so this recording was only trimmed and evened out: no transcript, pitch or quality checks yet.');
      const keep = body.keep === undefined || body.keep === null ? keepByDefault(measured.quality) : body.keep === true;
      if (!keep) warnings.push('Not kept: ' + (measured.quality?.issues.filter((i) => i.level === 'bad').map((i) => i.message).join(' ') ?? 'it did not pass the checks.') + ' Keep it anyway with PATCH keep: true.');
      const stored: StoredSample = { id: sid, kind, task, keep, ...measured, expected_text: expected, status, source, created_at: nowS() };
      const fresh = this.library().read(id) ?? row;
      fresh.profile = { ...(fresh.profile ?? { samples: [] }), samples: [...(fresh.profile?.samples ?? []), stored] };
      await this.rebuild(fresh);
      this.library().audit(principal, 'voice.sample.add', id, { sample: sid, kind, task, seconds: stored.seconds, kept: keep });
      const view = this.profile(principal, id).samples.find((s) => s.id === sid) as VoiceSample;
      return { ...view, warnings };
    });
  }

  /** One hidden `check_sample` job on the voice worker, awaited; null when there is no voice worker. */
  private async check(rc: RouteContext, principal: Principal, input: { path: string; kind: VoiceSampleKind; denoise: string; expected: string | null; clip: { start: number | null; end: number | null } }): Promise<{ result: Record<string, unknown>; file: string } | null> {
    const api = this.api;
    const model = api.config().voice_model;
    if (!api.pool.hasGenerator(model)) return null;
    const caller = api.caller(rc, principal);
    const job = api.jobs.submit({
      id: api.jobs.newId('voice'),
      kind: 'voice',
      model,
      op: 'check_sample',
      spec: { audio: { path: input.path }, kind: input.kind, denoise: input.denoise, expected_text: input.expected, language: null, start: input.clip.start, end: input.clip.end },
      public: { op: 'voice_sample', kind: input.kind },
      meta: { hidden: true, logical_op: 'voice_sample' },
      principal,
      cls: caller.cls,
      incognito: caller.incognito,
    });
    let done: JobRecord;
    try {
      done = await api.jobs.wait(job.id, CHECK_TIMEOUT_MS);
    } catch (error) {
      if (api.jobs.isActive(job.id)) await api.jobs.cancel(job.id).catch(() => null);
      throw error instanceof ApiError && error.status === 504 ? new ApiError(504, 'upstream_error', 'Checking the recording took too long; try again') : error;
    }
    try {
      if (done.state !== 'succeeded') {
        const invalid = done.error?.code === 'invalid_spec';
        throw new ApiError(invalid ? 422 : 502, invalid ? 'invalid_request' : 'upstream_error', done.error?.message ?? 'The recording could not be checked', invalid ? { param: 'audio' } : {});
      }
      const file = api.jobs.file(done, 'sample.wav');
      if (!file) throw new ApiError(502, 'upstream_error', 'The voice worker returned no cleaned recording');
      const kept = `${input.path}.clean.wav`;
      copyFileSync(file, kept);
      return { result: done.params.result, file: kept };
    } finally {
      if (!api.jobs.isActive(done.id)) {
        try {
          api.jobs.remove(done);
        } catch {
          // already gone
        }
      }
    }
  }

  /** Without the voice worker: trim and even out with ffmpeg on the server (no transcript, pitch or checks). */
  private async cleanHere(input: string, inputFormat: string[], kind: VoiceSampleKind, output: string, clip: { start: number | null; end: number | null }): Promise<ReturnType<typeof fromCheck>> {
    const rate = kind === 'singing' ? 44100 : 24000;
    const silence = kind === 'singing'
      ? 'silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.15,areverse,silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.15,areverse'
      : 'silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.1:stop_periods=-1:stop_duration=0.7:stop_threshold=-45dB';
    const filters = `${kind === 'singing' ? 'highpass=f=50' : 'highpass=f=70'},${silence},loudnorm=I=-20:TP=-1.5`;
    const cut = [...(clip.start !== null ? ['-ss', String(clip.start)] : []), ...(clip.end !== null ? ['-t', String(Math.max(0.1, clip.end - (clip.start ?? 0)))] : [])];
    const result = await ffmpeg(['-y', '-v', 'error', '-nostdin', ...inputFormat, ...cut, '-i', input, '-t', '900', '-vn', '-ac', '1', '-ar', String(rate), '-af', filters, '-t', '120', '-c:a', 'pcm_s16le', output], { timeoutMs: 180_000 });
    if (result.code !== 0 || !existsSync(output)) {
      rmSync(output, { force: true });
      throw bad('That file could not be read as audio. Send WAV, MP3, M4A, OGG, WebM or FLAC.', 'audio');
    }
    const secs = Math.round(((statSync(output).size - 44) / (rate * 2)) * 100) / 100;
    return { seconds: secs, sample_rate: rate, transcript: null, language: null, wer: null, quality: null, pitch: null };
  }

  /** `PATCH /v1/audio/voices/{id}/samples/{sid}`: keep or drop it, or correct its kind or task. */
  async updateSample(principal: Principal, id: string, sid: string, body: Record<string, unknown>): Promise<VoiceSample> {
    return this.locked(id, async () => {
      const row = this.editable(principal, id);
      const sample = row.profile?.samples.find((s) => s.id === sid);
      if (!SAMPLE_ID.test(sid) || !sample) throw new ApiError(404, 'not_found', 'Unknown sample');
      if (body.keep !== undefined) {
        if (typeof body.keep !== 'boolean') throw bad('keep must be true or false', 'keep');
        sample.keep = body.keep;
      }
      if (body.kind !== undefined) {
        const kind = cleanKind(body.kind);
        if (kind !== sample.kind && sample.sample_rate !== (kind === 'singing' ? 44100 : 24000)) {
          // Speech is kept at 24 kHz and singing at 44.1 kHz: convert the cleaned file.
          const path = sampleFile(this.dir, id, sid);
          const tmp = `${path}.convert.wav`;
          const rate = kind === 'singing' ? 44100 : 24000;
          const result = await ffmpeg(['-y', '-v', 'error', '-nostdin', '-f', 'wav', '-i', path, '-ar', String(rate), '-ac', '1', '-c:a', 'pcm_s16le', tmp], { timeoutMs: 120_000 });
          if (result.code !== 0) throw new ApiError(500, 'internal_error', 'The recording could not be converted');
          renameSync(tmp, path);
          sample.sample_rate = rate;
        }
        sample.kind = kind;
      }
      if (body.task !== undefined) sample.task = cleanTask(body.task, sample.kind);
      await this.rebuild(row);
      this.library().audit(principal, 'voice.sample.update', id, { sample: sid, keep: sample.keep, kind: sample.kind });
      return this.profile(principal, id).samples.find((s) => s.id === sid) as VoiceSample;
    });
  }

  async removeSample(principal: Principal, id: string, sid: string): Promise<void> {
    await this.locked(id, async () => {
      const row = this.editable(principal, id);
      const samples = row.profile?.samples ?? [];
      if (!SAMPLE_ID.test(sid) || !samples.some((s) => s.id === sid)) throw new ApiError(404, 'not_found', 'Unknown sample');
      row.profile = { ...(row.profile as StoredProfile), samples: samples.filter((s) => s.id !== sid) };
      rmSync(sampleFile(this.dir, id, sid), { force: true });
      await this.rebuild(row);
      this.library().audit(principal, 'voice.sample.delete', id, { sample: sid });
    });
  }

  // ---- the combined references ---------------------------------------------------------------------------------

  /** Join `files` (all of one sample rate) with 0.25 s gaps into `output`, at most `limit` seconds. */
  private async join(files: string[], rate: number, limit: number, output: string): Promise<boolean> {
    if (!files.length) {
      rmSync(output, { force: true });
      return false;
    }
    const inputs: string[] = [];
    const labels: string[] = [];
    files.forEach((file, index) => {
      inputs.push('-f', 'wav', '-i', file);
      labels.push(`[${index}:a]aresample=${rate},apad=pad_dur=0.25[a${index}]`);
    });
    const graph = `${labels.join(';')};${files.map((_, i) => `[a${i}]`).join('')}concat=n=${files.length}:v=0:a=1[out]`;
    const tmp = `${output}.tmp.wav`;
    const result = await ffmpeg(['-y', '-v', 'error', '-nostdin', ...inputs, '-filter_complex', graph, '-map', '[out]', '-ac', '1', '-ar', String(rate), '-t', String(limit), '-c:a', 'pcm_s16le', tmp], { timeoutMs: 180_000 });
    if (result.code !== 0 || !existsSync(tmp)) {
      rmSync(tmp, { force: true });
      throw new ApiError(500, 'internal_error', 'The voice reference could not be rebuilt');
    }
    renameSync(tmp, output);
    return true;
  }

  /**
   * Rebuild `<id>.wav` (best speech, up to `reference_seconds`) and `<id>.sung.wav` (best singing, up to 25 s) from the
   * kept samples, and save the row. A voice whose kept speech is gone has no `<id>.wav` (it cannot speak until it
   * gets some), but keeps its other recordings.
   */
  async rebuild(row: VoiceRow): Promise<void> {
    const profile = row.profile as StoredProfile;
    const settings = this.settingsOf();
    const pick = (ranked: StoredSample[], limit: number): string[] => {
      const out: string[] = [];
      let total = 0;
      for (const s of ranked) {
        const path = sampleFile(this.dir, row.id, s.id);
        if (!existsSync(path)) continue;
        out.push(path);
        total += s.seconds + 0.25;
        if (total >= limit) break;
      }
      return out;
    };
    const speechWav = join(this.dir, `${row.id}.wav`);
    const hadSpeech = existsSync(speechWav);
    const madeSpeech = await this.join(pick(rankedSpeech(profile.samples), settings.reference_seconds), 24000, settings.reference_seconds, speechWav);
    await this.join(pick(rankedSinging(profile.samples), SUNG_REFERENCE_SECONDS), 44100, SUNG_REFERENCE_SECONDS, join(this.dir, `${row.id}.sung.wav`));
    if (madeSpeech) {
      const data = readFileSync(speechWav);
      row.seconds = this.library().wavSeconds(speechWav);
      row.sha256 = createHash('sha256').update(data).digest('hex');
    } else row.seconds = 0;
    if (hadSpeech !== madeSpeech) rmSync(join(this.dir, 'previews', `${row.id}.mp3`), { force: true });
    row.updated_at = nowS();
    this.library().write(row);
  }

  // ---- singing ---------------------------------------------------------------------------------------------------

  /** A voice a song can be sung in: its sung reference (or speech), sung style clips, trained model and range. */
  singer(principal: Principal | null, id: unknown, trusted = false): SingerVoice {
    if (typeof id !== 'string' || !/^v[0-9a-f]{8}$/.test(id)) throw bad('singer_voice must be a cloned voice of your voice library (one made from a recording, not a blend or a built-in voice)', 'singer_voice');
    const lib = this.library();
    // `trusted`: the server's own follow-up of a request whose voice was checked when it was made. Otherwise a voice
    // the caller may not use is a 404, as on every speech route.
    const row: VoiceRow | null = trusted ? lib.read(id) : lib.own(principal, id, `Unknown voice ${id}: it is not in your voice library (see GET /v1/audio/voices)`);
    if (!row) throw bad('singer_voice must be a cloned voice of your voice library (one made from a recording, not a blend or a built-in voice)', 'singer_voice');
    this.reconcileTraining(row);
    const sung = join(this.dir, `${id}.sung.wav`);
    const spoken = join(this.dir, `${id}.wav`);
    const profile = row.profile;
    const samplePath = existsSync(sung) ? sung : spoken;
    if (!existsSync(samplePath)) throw bad(`The voice ${row.name} has no recordings to sing from yet`, 'singer_voice');
    const out: SingerVoice = { id, name: row.name, samplePath, from: existsSync(sung) ? 'singing' : 'speech' };
    if (profile) {
      const checkpoint = join(this.dir, id, 'model', 'voice_model.pth');
      if (profile.model?.state === 'ready' && existsSync(checkpoint)) {
        out.checkpointPath = checkpoint;
        // The mean style of the sung clips helps together with a voice model (0.959 -> 0.964 on the singing test)
        // but not zero-shot (0.955 -> 0.951), where the sung prompt's own style is closer
        // (docs/benchmarks/voice-cloning.md).
        const styles = rankedSinging(profile.samples).map((s) => sampleFile(this.dir, id, s.id)).filter((p) => existsSync(p)).slice(0, 20);
        if (styles.length >= 2) out.stylePaths = styles;
      }
      const range = rangeOf(profile);
      if (range) out.range = { lowest_midi: range.lowest_midi, highest_midi: range.highest_midi, center_midi: range.center_midi, voice_type: range.voice_type, estimated: range.estimated };
    }
    return out;
  }

  // ---- training ------------------------------------------------------------------------------------------------

  /** `POST /v1/audio/voices/{id}/train`: fine-tune Seed-VC on the kept recordings (a job on the music-voice worker). */
  async train(rc: RouteContext, principal: Principal, id: string, body: Record<string, unknown>): Promise<JobRecord> {
    refuseInIncognito(rc, 'A voice model');
    const target = body.target === undefined || body.target === null ? 'singing' : String(body.target);
    if (!(VOICE_TRAIN_TARGETS as readonly string[]).includes(target)) throw bad(`target must be ${VOICE_TRAIN_TARGETS.join(' or ')}`, 'target');
    if (target === 'speech') return this.trainSpeech(rc, principal, id, body);
    const settings = this.settingsOf();
    const steps = body.steps === undefined || body.steps === null || body.steps === 'auto' ? settings.train_steps : Number(body.steps);
    if (steps !== null && (!Number.isInteger(steps) || steps < 50 || steps > 5000)) throw bad('steps must be "auto" or a whole number from 50 to 5000', 'steps');
    const use = body.use === undefined || body.use === null ? 'all' : String(body.use);
    if (!['all', 'singing', 'speech'].includes(use)) throw bad('use must be all, singing or speech', 'use');
    const api = this.api;
    if (!api.pool.hasGenerator(VOICE_TRAIN_MODEL)) throw new ApiError(503, 'model_unavailable', 'Training a voice model needs the voice-swap worker (music-voice), which is not installed on this server');
    const unhealthy = api.pool.unhealthyReason(VOICE_TRAIN_MODEL);
    if (unhealthy) throw new ApiError(503, 'model_unavailable', `The voice-swap worker is not available: ${unhealthy}`);
    return this.locked(id, async () => {
      const row = this.editable(principal, id);
      this.reconcileTraining(row);
      const profile = row.profile as StoredProfile;
      if (profile.model?.state === 'training' && profile.model.job_id && api.jobs.isActive(profile.model.job_id)) throw new ApiError(409, 'conflict', 'This voice is already being trained', { param: 'id' });
      const chosen = profile.samples.filter((s) => s.keep && (use === 'all' || s.kind === use) && existsSync(sampleFile(this.dir, id, s.id)));
      const total = chosen.reduce((sum, s) => sum + s.seconds, 0);
      if (total < settings.train_min_seconds) throw bad(`Training needs at least ${settings.train_min_seconds} s of kept recordings${use === 'all' ? '' : ` (${use})`}; this voice has ${total.toFixed(0)} s`, 'use');
      api.jobs.admit(principal, 'voice', VOICE_TRAIN_MODEL, 1);
      const caller = api.caller(rc, principal);
      const job = api.jobs.submit({
        id: api.jobs.newId('voice'),
        kind: 'voice',
        model: VOICE_TRAIN_MODEL,
        op: 'finetune',
        spec: { samples: chosen.map((s) => ({ path: sampleFile(this.dir, id, s.id), kind: s.kind })), steps, batch_size: 2 },
        public: { op: 'voice_train', voice: id, voice_name: row.name, steps: steps ?? 'auto', use, samples: chosen.length, audio_seconds: Math.round(total) },
        meta: { name: `Voice model: ${row.name}`.slice(0, 80), logical_op: 'voice_train', voice_id: id, sample_ids: chosen.map((s) => s.id), use },
        principal,
        cls: caller.cls,
        incognito: caller.incognito,
      });
      profile.model = { state: 'training', job_id: job.id, trained_at: profile.model?.trained_at ?? null, steps: profile.model?.steps ?? null, audio_seconds: profile.model?.audio_seconds ?? null, samples: profile.model?.samples ?? null, sample_ids: profile.model?.sample_ids ?? [], error: null, use: use as StoredModel['use'] };
      this.library().write(row);
      this.library().audit(principal, 'voice.train', id, { job: job.id, steps, samples: chosen.length, seconds: Math.round(total) });
      return job;
    });
  }

  /**
   * `POST /v1/audio/voices/{id}/train` `{target: "speech"}`: a speech model, a LoRA on Chatterbox's T3 trained on the
   * kept speech recordings with their transcripts (op `finetune_speech` of the voice worker, workers/voice/speech_finetune.py).
   * Chatterbox (English) then speaks this voice with it.
   */
  private async trainSpeech(rc: RouteContext, principal: Principal, id: string, body: Record<string, unknown>): Promise<JobRecord> {
    const steps = body.steps === undefined || body.steps === null || body.steps === 'auto' ? null : Number(body.steps);
    if (steps !== null && (!Number.isInteger(steps) || steps < 20 || steps > 5000)) throw bad('steps must be "auto" or a whole number from 20 to 5000', 'steps');
    const api = this.api;
    if (!api.pool.hasGenerator(SPEECH_TRAIN_MODEL)) throw new ApiError(503, 'model_unavailable', 'Training a speech model needs the voice worker (Chatterbox), which is not installed on this server');
    const unhealthy = api.pool.unhealthyReason(SPEECH_TRAIN_MODEL);
    if (unhealthy) throw new ApiError(503, 'model_unavailable', `The voice worker is not available: ${unhealthy}`);
    return this.locked(id, async () => {
      const row = this.editable(principal, id);
      this.reconcileTraining(row);
      const profile = row.profile as StoredProfile;
      const current = profile.speech_model;
      if (current?.state === 'training' && current.job_id && api.jobs.isActive(current.job_id)) throw new ApiError(409, 'conflict', 'This voice\'s speech model is already being trained', { param: 'id' });
      const chosen = profile.samples.filter((s) => s.keep && s.kind === 'speech' && existsSync(sampleFile(this.dir, id, s.id)));
      const total = chosen.reduce((sum, s) => sum + s.seconds, 0);
      if (total < SPEECH_TRAIN_MIN_SECONDS) throw bad(`A speech model needs at least ${SPEECH_TRAIN_MIN_SECONDS} s of kept speech (2 to 5 minutes sound best); this voice has ${total.toFixed(0)} s`, 'target');
      api.jobs.admit(principal, 'voice', SPEECH_TRAIN_MODEL, 1);
      const caller = api.caller(rc, principal);
      const samples = chosen.map((s) => ({ path: sampleFile(this.dir, id, s.id), text: s.expected_text && (s.wer ?? 1) <= 0.15 ? s.expected_text : s.transcript, language: s.language }));
      const job = api.jobs.submit({
        id: api.jobs.newId('voice'),
        kind: 'voice',
        model: SPEECH_TRAIN_MODEL,
        op: 'finetune_speech',
        spec: { samples, references: speechReferences(this.dir, row).map((r) => ({ path: r.path, text: r.text })), steps },
        public: { op: 'voice_train_speech', voice: id, voice_name: row.name, steps: steps ?? 'auto', samples: chosen.length, audio_seconds: Math.round(total) },
        meta: { name: `Speech model: ${row.name}`.slice(0, 80), logical_op: 'voice_train_speech', voice_id: id, sample_ids: chosen.map((s) => s.id), use: 'speech' },
        principal,
        cls: caller.cls,
        incognito: caller.incognito,
      });
      profile.speech_model = { state: 'training', job_id: job.id, trained_at: current?.trained_at ?? null, steps: current?.steps ?? null, audio_seconds: current?.audio_seconds ?? null, samples: current?.samples ?? null, sample_ids: current?.sample_ids ?? [], error: null, use: 'speech' };
      this.library().write(row);
      this.library().audit(principal, 'voice.train', id, { job: job.id, target: 'speech', steps, samples: chosen.length, seconds: Math.round(total) });
      return job;
    });
  }

  /** A speech-model job of this voice finished: keep the adapter (or the error). */
  private finishSpeech(record: JobRecord, id: string): void {
    const row = this.library().read(id);
    const model = row?.profile?.speech_model;
    if (!row || !model || model.job_id !== record.id) return;
    const target = speechAdapterPath(this.dir, id);
    if (record.state === 'succeeded') {
      const file = this.api.jobs.file(record, SPEECH_ADAPTER_FILE);
      if (!file) {
        model.state = 'failed';
        model.error = 'The training finished without a model file';
      } else {
        mkdirSync(join(this.dir, id, 'speech'), { recursive: true });
        copyFileSync(file, `${target}.tmp`);
        renameSync(`${target}.tmp`, target);
        const result = record.params.result;
        model.state = 'ready';
        model.error = null;
        model.trained_at = nowS();
        model.steps = typeof result.steps === 'number' ? result.steps : null;
        model.audio_seconds = typeof result.audio_seconds === 'number' ? result.audio_seconds : ((record.params.public.audio_seconds as number) ?? null);
        model.sample_ids = Array.isArray(record.params.meta.sample_ids) ? (record.params.meta.sample_ids as string[]) : [];
        model.samples = model.sample_ids.length;
      }
    } else {
      const previous = existsSync(target) && model.trained_at !== null;
      model.state = previous ? 'ready' : 'failed';
      model.error = record.state === 'cancelled' ? 'The training was cancelled' : (record.error?.message ?? 'The training failed');
    }
    writeFileAtomic(join(this.dir, `${id}.json`), JSON.stringify(row), 0o640);
  }

  /** A training job of this voice finished: keep its model (or its error). Called on the job's end and lazily. */
  finishTraining(record: JobRecord): void {
    const id = record.params.meta.voice_id;
    if (typeof id !== 'string') return;
    if (record.params.meta.logical_op === 'voice_train_speech') return this.finishSpeech(record, id);
    const lib = this.library();
    const row = lib.read(id);
    if (!row?.profile?.model || row.profile.model.job_id !== record.id) return;
    const model = row.profile.model;
    if (record.state === 'succeeded') {
      const file = this.api.jobs.file(record, 'voice_model.pth');
      if (!file) {
        model.state = 'failed';
        model.error = 'The training finished without a model file';
      } else {
        const folder = join(this.dir, id, 'model');
        mkdirSync(folder, { recursive: true });
        const tmp = join(folder, 'voice_model.pth.tmp');
        copyFileSync(file, tmp);
        renameSync(tmp, join(folder, 'voice_model.pth'));
        const result = record.params.result;
        model.state = 'ready';
        model.error = null;
        model.trained_at = nowS();
        model.steps = typeof result.steps === 'number' ? result.steps : typeof record.params.public.steps === 'number' ? record.params.public.steps : null;
        model.audio_seconds = typeof result.audio_seconds === 'number' ? result.audio_seconds : (record.params.public.audio_seconds as number) ?? null;
        model.samples = Array.isArray(record.params.meta.sample_ids) ? record.params.meta.sample_ids.length : null;
        model.sample_ids = Array.isArray(record.params.meta.sample_ids) ? (record.params.meta.sample_ids as string[]) : [];
      }
    } else {
      // A model trained before stays usable after a failed or cancelled retraining.
      const previous = existsSync(join(this.dir, id, 'model', 'voice_model.pth')) && model.trained_at !== null;
      model.state = previous ? 'ready' : 'failed';
      model.error = record.state === 'cancelled' ? 'The training was cancelled' : (record.error?.message ?? 'The training failed');
    }
    model.job_id = record.id;
    writeFileAtomic(join(this.dir, `${id}.json`), JSON.stringify(row), 0o640);
  }

  /** A row still marked training whose job has ended (the server was down, or the event was missed). */
  private reconcileTraining(row: VoiceRow): void {
    const speech = row.profile?.speech_model;
    if (speech?.state === 'training' && speech.job_id && !this.api.jobs.isActive(speech.job_id)) {
      const record = this.api.jobs.get(speech.job_id);
      if (record) this.finishSpeech(record, row.id);
      else {
        speech.state = existsSync(speechAdapterPath(this.dir, row.id)) && speech.trained_at ? 'ready' : 'failed';
        speech.error = speech.state === 'failed' ? 'The training job is gone' : null;
        this.library().write(row);
      }
      const fresh = this.library().read(row.id);
      if (fresh?.profile) row.profile = fresh.profile;
    }
    const model = row.profile?.model;
    if (model?.state !== 'training' || !model.job_id) return;
    if (this.api.jobs.isActive(model.job_id)) return;
    const record = this.api.jobs.get(model.job_id);
    if (record) {
      this.finishTraining(record);
      const fresh = this.library().read(row.id);
      if (fresh?.profile) row.profile = fresh.profile;
    } else {
      model.state = existsSync(join(this.dir, row.id, 'model', 'voice_model.pth')) && model.trained_at ? 'ready' : 'failed';
      model.error = model.state === 'failed' ? 'The training job is gone' : null;
      this.library().write(row);
    }
  }

  /** `DELETE /v1/audio/voices/{id}/model`: forget the trained model (songs are sung zero-shot again). */
  async removeModel(principal: Principal, id: string, target: string = 'singing'): Promise<void> {
    await this.locked(id, async () => {
      const row = this.editable(principal, id);
      if (target === 'speech') {
        const speech = row.profile?.speech_model;
        if (speech?.state === 'training' && speech.job_id && this.api.jobs.isActive(speech.job_id)) await this.api.jobs.cancel(speech.job_id).catch(() => null);
        rmSync(join(this.dir, id, 'speech'), { recursive: true, force: true });
        if (row.profile) delete row.profile.speech_model;
        this.library().write(row);
        this.library().audit(principal, 'voice.model.delete', id, { target: 'speech' });
        return;
      }
      const model = row.profile?.model;
      if (model?.state === 'training' && model.job_id && this.api.jobs.isActive(model.job_id)) await this.api.jobs.cancel(model.job_id).catch(() => null);
      rmSync(join(this.dir, id, 'model'), { recursive: true, force: true });
      if (row.profile) delete row.profile.model;
      this.library().write(row);
      this.library().audit(principal, 'voice.model.delete', id, {});
    });
  }
}
