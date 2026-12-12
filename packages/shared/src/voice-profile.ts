/**
 * Voice profiles: a cloned voice made of many recordings (speech and singing) instead of one clip. Each recording is
 * a sample with its own quality checks, transcript and pitch; the profile combines the kept ones into references for
 * speech, a sung reference for music, a measured singing range, and optionally a fine-tuned voice model.
 * docs/VOICE-PROFILES.md explains it for people; the routes are `/v1/audio/voices/{id}/samples|profile|train`.
 */

export const VOICE_SAMPLE_KINDS = ['speech', 'singing'] as const;
export type VoiceSampleKind = (typeof VOICE_SAMPLE_KINDS)[number];

/** What the person was asked to do (the guided flow), or `upload` / `free` for anything else. */
export const VOICE_SAMPLE_TASKS = ['read', 'free', 'scale', 'sustain', 'verse', 'upload', 'legacy'] as const;
export type VoiceSampleTask = (typeof VOICE_SAMPLE_TASKS)[number];

export type VoiceSampleIssueCode = 'too_short' | 'too_long' | 'clipping' | 'noisy' | 'quiet' | 'silent' | 'mismatch' | 'no_pitch' | 'no_speech';

export interface VoiceSampleIssue {
  code: VoiceSampleIssueCode;
  /** Plain words for the person, with what to do about it. */
  message: string;
  /** `warn`: kept but not ideal; `bad`: not used unless the person keeps it anyway. */
  level: 'warn' | 'bad';
}

/** Measurements of one recording, before and after cleaning. */
export interface VoiceSampleQuality {
  /** 0 (unusable) to 1 (studio). Samples are ranked by it when references are picked. */
  score: number;
  /** Estimated signal-to-noise ratio (speech level against the quietest frames), dB. */
  snr_db: number | null;
  /** The noise floor before cleaning, dBFS. */
  noise_db: number | null;
  /** Share of samples at full scale in the original (0..1). */
  clipping: number;
  peak_db: number;
  /** Mean level of the voiced parts after cleaning, dBFS. */
  loudness_db: number | null;
  /** Seconds kept after trimming. */
  seconds: number;
  /** Seconds with voice in them (pitch found or speech energy). */
  voiced_seconds: number;
  /** A noise reduction pass was applied. */
  denoised: boolean;
  /** Seconds of silence cut from the start and end (and long pauses, for speech). */
  trimmed_seconds: number;
  issues: VoiceSampleIssue[];
}

/** Pitch of one recording: voiced frames by note (MIDI number -> seconds), and a summary. */
export interface VoicePitch {
  median_hz: number;
  /** 5th and 95th percentile of the voiced frames. */
  low_hz: number;
  high_hz: number;
  /** [midi note, seconds] pairs, ascending, notes held under 0.05 s left out. */
  histogram: [number, number][];
}

export interface VoiceSample {
  /** `s` + 8 hex digits. */
  id: string;
  kind: VoiceSampleKind;
  task: VoiceSampleTask;
  /** Used for the voice. New samples are kept unless their quality is `bad`. */
  keep: boolean;
  /** Seconds of the cleaned recording. */
  seconds: number;
  /** What the listening model heard (lyrics for singing; may be rough). */
  transcript: string | null;
  language: string | null;
  /** The sentence the person was asked to read (guided flow). */
  expected_text: string | null;
  /** Word error rate of the transcript against `expected_text` (0..1). */
  wer: number | null;
  /** `ready`: checked by the voice worker; `unchecked`: cleaned on the server only (the worker was not available). */
  status: 'ready' | 'unchecked';
  quality: VoiceSampleQuality | null;
  pitch: VoicePitch | null;
  source: 'upload' | 'recording' | 'job' | 'legacy';
  created_at: number;
  /** The cleaned WAV. */
  audio_url: string;
}

export const VOICE_RANGE_TYPES = ['bass', 'baritone', 'tenor', 'alto', 'soprano'] as const;
export type VoiceRangeType = (typeof VOICE_RANGE_TYPES)[number];

/** A singer's range, from the sung samples (and the speaking voice, as a fallback or to refine the low end). */
export interface VoiceRange {
  /** Lowest and highest notes sung for at least a moment (MIDI numbers, and names like "A2"). */
  lowest_midi: number;
  highest_midi: number;
  lowest_note: string;
  highest_note: string;
  /** The comfortable part: where most of the singing sits (15th to 85th percentile of the time). */
  tessitura_low_midi: number;
  tessitura_high_midi: number;
  tessitura_low_note: string;
  tessitura_high_note: string;
  /** Middle of the tessitura (MIDI, fractional): songs are moved to put their vocal line here. */
  center_midi: number;
  /** Nearest classical voice type (approximate, from the tessitura). */
  voice_type: VoiceRangeType;
  /** `singing`: measured from sung samples; `speech`: guessed from the speaking voice; `combined`: both. */
  source: 'singing' | 'speech' | 'combined';
  /** True when no sung samples back it (a guess from speech). */
  estimated: boolean;
  singing_seconds: number;
  speech_seconds: number;
  /** [midi, seconds] of all kept sung samples (speech when there are none). */
  histogram: [number, number][];
}

export interface VoiceModelInfo {
  /** `none`: never trained; `training`: a job is running; `ready`: in use; `failed`: the last run failed. */
  state: 'none' | 'training' | 'ready' | 'failed';
  job_id: string | null;
  trained_at: number | null;
  /** Training steps, seconds of audio and samples the ready model learned from. */
  steps: number | null;
  audio_seconds: number | null;
  samples: number | null;
  /** True when samples changed since the model was trained (train again to include them). */
  stale: boolean;
  error: string | null;
  /** Where the trained model is used. */
  used_for: ('singing' | 'speech')[];
}

/** The short form in the voice list (`VoiceLibraryEntry.profile`). */
export interface VoiceProfileSummary {
  samples: number;
  kept: number;
  speech_seconds: number;
  singing_seconds: number;
  /** A sung reference exists (the voice can sing from its own singing). */
  sings: boolean;
  range: Pick<VoiceRange, 'lowest_note' | 'highest_note' | 'tessitura_low_note' | 'tessitura_high_note' | 'voice_type' | 'estimated'> | null;
  model: VoiceModelInfo['state'];
  /** The speech model (a Chatterbox LoRA on the speech recordings, docs/VOICE-PROFILES.md); absent on older servers. */
  speech_model?: VoiceModelInfo['state'];
}

/** `GET /v1/audio/voices/{id}/profile`. */
export interface VoiceProfile {
  id: string;
  name: string;
  samples: VoiceSample[];
  /** Seconds of kept speech and kept singing. */
  speech_seconds: number;
  singing_seconds: number;
  range: VoiceRange | null;
  /** Sample ids used as references, best first. */
  references: { speech: string[]; singing: string[] };
  model: VoiceModelInfo;
  /** The speech model: Chatterbox (English) speaks this voice with it. Absent on older servers. */
  speech_model?: VoiceModelInfo;
  /** What the profile is good for now, and what would make it better. */
  readiness: {
    speech: 'none' | 'basic' | 'good' | 'great';
    singing: 'none' | 'from_speech' | 'basic' | 'good' | 'great';
    can_train: boolean;
    advice: string[];
  };
  limits: VoiceProfileLimits;
}

export interface VoiceProfileLimits {
  max_samples: number;
  sample_max_seconds: number;
  sample_min_seconds: number;
  /** Kept audio (seconds) needed before a voice model can be trained. */
  train_min_seconds: number;
  /** Seconds of speech put together for the single-file reference (`/sample`). */
  reference_seconds: number;
}

/** `POST /v1/audio/voices/{id}/samples` (JSON; multipart sends the audio as file field `file`). */
export interface VoiceSampleRequest {
  audio?: string;
  kind?: VoiceSampleKind;
  task?: VoiceSampleTask;
  /** The sentence the person read (guided flow): the transcript is checked against it. */
  expected_text?: string;
  source?: 'upload' | 'recording';
  /** `auto` (default): only when the recording is noisy; `on`; `off`. */
  denoise?: 'auto' | 'on' | 'off';
  /** Or a stretch of a finished speech or sound job. */
  from_job?: { job_id: string; start?: number; end?: number };
}

/** `POST /v1/audio/voices/{id}/train`. */
export interface VoiceTrainRequest {
  /** Training steps, or "auto" (default): about 20 passes over the recordings, 100 to 1500 steps. */
  steps?: number | 'auto';
  /** Which samples to learn from: `all` kept samples (default), only `singing`, or only `speech`. */
  use?: 'all' | 'singing' | 'speech';
  /** `singing` (default): the Seed-VC singing model; `speech`: the Chatterbox speech model (kept speech only). */
  target?: 'singing' | 'speech';
}

// ---- the guided recording session --------------------------------------------------------------------------------

export interface VoiceGuideStep {
  id: string;
  kind: VoiceSampleKind;
  task: VoiceSampleTask;
  title: string;
  /** What to do, in a sentence or two. */
  instructions: string;
  /** Text to read or lyrics to sing (null: free). */
  text: string | null;
  /** Suggested length, seconds. */
  seconds: number;
  /** Optional steps can be skipped (singing steps are optional for a speech-only voice). */
  optional: boolean;
}

/** Phonetically rich sentences (Harvard sentences, IEEE 1969, public domain) and a few with feeling. */
export const VOICE_GUIDE_SENTENCES = [
  'The birch canoe slid on the smooth planks.',
  'A large size in stockings is hard to sell.',
  'The boy was there when the sun rose.',
  'Kick the ball straight and follow through.',
  'Oh, that is wonderful news! I really did not expect it.',
  'Wait, are you sure about that? Tell me again, slowly.',
  'We talked for hours about the old days, the friends we had, and the places we wanted to see.',
  'Please call Stella and ask her to bring these things with her from the store.',
] as const;

/** A public-domain verse everybody can sing (Amazing Grace, John Newton, 1779). */
export const VOICE_GUIDE_VERSE = 'Amazing grace, how sweet the sound\nThat saved a wretch like me\nI once was lost, but now am found\nWas blind, but now I see';

export const VOICE_GUIDE: VoiceGuideStep[] = [
  ...VOICE_GUIDE_SENTENCES.map((text, index): VoiceGuideStep => ({
    id: `read-${index + 1}`,
    kind: 'speech',
    task: 'read',
    title: `Read sentence ${index + 1}`,
    instructions: 'Read it aloud in your normal voice, at a normal distance from the microphone.',
    text,
    seconds: 6,
    optional: index >= 4,
  })),
  { id: 'free', kind: 'speech', task: 'free', title: 'Talk freely', instructions: 'Talk for about 30 seconds about anything: your day, a story, a recipe. Natural speech teaches the voice its rhythm.', text: null, seconds: 30, optional: true },
  { id: 'scale', kind: 'singing', task: 'scale', title: 'Sing a scale, low to high', instructions: 'On "ah", start at your lowest comfortable note and sing up one note at a time to your highest, then back down. Do not strain: stop where it gets hard.', text: null, seconds: 20, optional: true },
  { id: 'sustain-low', kind: 'singing', task: 'sustain', title: 'Hold a low note', instructions: 'Sing a low, comfortable note on "ah" and hold it steady for about 4 seconds.', text: null, seconds: 5, optional: true },
  { id: 'sustain-mid', kind: 'singing', task: 'sustain', title: 'Hold a middle note', instructions: 'Now a note in the middle of your range, held for about 4 seconds.', text: null, seconds: 5, optional: true },
  { id: 'sustain-high', kind: 'singing', task: 'sustain', title: 'Hold a high note', instructions: 'And a high note you can still sing cleanly, held for about 4 seconds.', text: null, seconds: 5, optional: true },
  { id: 'verse', kind: 'singing', task: 'verse', title: 'Sing a verse', instructions: 'Sing this verse (or one of any song you know well) the way you like to sing. Sing for 20 to 60 seconds.', text: VOICE_GUIDE_VERSE, seconds: 30, optional: true },
];

// ---- notes and ranges (pure: the server computes, the UI and tests use the same code) ---------------------------

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

export function hzToMidi(hz: number): number {
  return 69 + 12 * Math.log2(hz / 440);
}

export function midiToHz(midi: number): number {
  return 440 * 2 ** ((midi - 69) / 12);
}

/** 57 -> "A3" (scientific pitch notation, middle C = C4 = 60). */
export function midiToNote(midi: number): string {
  const m = Math.round(midi);
  return `${NOTE_NAMES[((m % 12) + 12) % 12]}${Math.floor(m / 12) - 1}`;
}

/** Notes held for less than this in all (seconds) do not count as part of the range (a crack, a slide). */
export const RANGE_MIN_SECONDS = 0.25;

function addHistogram(into: Map<number, number>, histogram: [number, number][] | undefined | null): void {
  for (const [midi, seconds] of histogram ?? []) {
    if (Number.isFinite(midi) && Number.isFinite(seconds) && seconds > 0) into.set(midi, (into.get(midi) ?? 0) + seconds);
  }
}

/** The MIDI note below which `share` of the time lies. */
function percentile(entries: [number, number][], share: number): number {
  const total = entries.reduce((sum, [, s]) => sum + s, 0);
  let run = 0;
  for (const [midi, seconds] of entries) {
    run += seconds;
    if (run >= total * share) return midi;
  }
  return entries[entries.length - 1]?.[0] ?? 60;
}

/**
 * Lowest and highest notes that are really part of the range: held for `RANGE_MIN_SECONDS` in all, and not cut off
 * from the rest by a gap of more than 3 semitones (an isolated squeak or a pitch-tracker octave error).
 */
function extremes(entries: [number, number][]): [number, number] | null {
  const solid = entries.filter(([, s]) => s >= RANGE_MIN_SECONDS).map(([m]) => m);
  if (!solid.length) return null;
  const core = percentile(entries, 0.5);
  let low = core;
  let high = core;
  for (const m of [...solid].filter((m) => m <= core).sort((a, b) => b - a)) {
    if (low - m > 3) break;
    low = m;
  }
  for (const m of [...solid].filter((m) => m >= core).sort((a, b) => a - b)) {
    if (m - high > 3) break;
    high = m;
  }
  return [low, high];
}

export function voiceTypeOf(centerMidi: number): VoiceRangeType {
  // Typical tessitura middles: bass ~ D3 (50), baritone ~ F3 (53), tenor ~ A3 (57), alto ~ E4 (64), soprano ~ A4 (69).
  if (centerMidi < 51.5) return 'bass';
  if (centerMidi < 55) return 'baritone';
  if (centerMidi < 60.5) return 'tenor';
  if (centerMidi < 66.5) return 'alto';
  return 'soprano';
}

/** A sample as the range needs it. */
export interface RangeInput {
  kind: VoiceSampleKind;
  keep: boolean;
  seconds: number;
  pitch: { median_hz: number; histogram: [number, number][] } | null;
}

/**
 * The singing range of a profile. Sung samples give it directly. With speech only, it is guessed: people speak about a
 * quarter of the way up their range, so an untrained voice usually sings from about 5 semitones below its speaking
 * pitch to about an octave and a half above it, and sits most comfortably from that pitch to 9 semitones above it
 * (marked `estimated`). With both, the sung range is used and a speaking voice that
 * goes lower than any sung note extends the low end (people often do not sing their lowest notes in a scale).
 */
export function computeVoiceRange(samples: RangeInput[]): VoiceRange | null {
  const kept = samples.filter((s) => s.keep && s.pitch);
  const sung = new Map<number, number>();
  const spoken = new Map<number, number>();
  let singingSeconds = 0;
  let speechSeconds = 0;
  for (const s of kept) {
    if (s.kind === 'singing') {
      addHistogram(sung, s.pitch?.histogram);
      singingSeconds += s.seconds;
    } else {
      addHistogram(spoken, s.pitch?.histogram);
      speechSeconds += s.seconds;
    }
  }
  const sorted = (m: Map<number, number>): [number, number][] => [...m.entries()].sort((a, b) => a[0] - b[0]).map(([k, v]) => [k, Math.round(v * 100) / 100]);
  const sungEntries = sorted(sung);
  const speechEntries = sorted(spoken);
  const sungTotal = sungEntries.reduce((sum, [, s]) => sum + s, 0);
  const round = (x: number): number => Math.round(x * 10) / 10;
  const build = (low: number, high: number, tLow: number, tHigh: number, source: VoiceRange['source'], histogram: [number, number][]): VoiceRange => {
    const center = round((tLow + tHigh) / 2);
    return {
      lowest_midi: low,
      highest_midi: high,
      lowest_note: midiToNote(low),
      highest_note: midiToNote(high),
      tessitura_low_midi: tLow,
      tessitura_high_midi: tHigh,
      tessitura_low_note: midiToNote(tLow),
      tessitura_high_note: midiToNote(tHigh),
      center_midi: center,
      voice_type: voiceTypeOf(center),
      source,
      estimated: source === 'speech',
      singing_seconds: round(singingSeconds),
      speech_seconds: round(speechSeconds),
      histogram,
    };
  };
  if (sungTotal >= 1.5) {
    const ends = extremes(sungEntries);
    if (ends) {
      let [low, high] = ends;
      const tLow = Math.max(low, percentile(sungEntries, 0.15));
      const tHigh = Math.min(high, Math.max(tLow, percentile(sungEntries, 0.85)));
      const speechEnds = speechEntries.length ? extremes(speechEntries) : null;
      const source: VoiceRange['source'] = speechEnds ? 'combined' : 'singing';
      // A spoken low end a little below the lowest sung note is a note the person has (at most 4 semitones lower).
      if (speechEnds && speechEnds[0] < low && low - speechEnds[0] <= 4) low = speechEnds[0];
      high = Math.max(high, tHigh);
      return build(low, high, tLow, tHigh, source, sungEntries);
    }
  }
  if (!speechEntries.length) return null;
  const speechTotal = speechEntries.reduce((sum, [, s]) => sum + s, 0);
  if (speechTotal < 1) return null;
  const median = percentile(speechEntries, 0.5);
  return build(median - 5, median + 17, median, median + 9, 'speech', speechEntries);
}

/**
 * Semitones to move a song so its vocal line sits in a singer's range. `vocal` is the song's own vocal tessitura
 * (MIDI 15th and 85th percentile). The shift puts the middles together, then is nudged so the whole line fits inside
 * the singer's lowest and highest notes when it can. `octaves`: only whole octaves (the backing stays in its key).
 */
export function keyShift(vocal: { low: number; high: number }, singer: Pick<VoiceRange, 'lowest_midi' | 'highest_midi' | 'center_midi'>, octaves = false, limit = 12): number {
  const middle = (vocal.low + vocal.high) / 2;
  const fit = (shift: number): number => {
    const lo = vocal.low + shift;
    const hi = vocal.high + shift;
    return Math.max(0, singer.lowest_midi - lo) + Math.max(0, hi - singer.highest_midi);
  };
  const candidates: number[] = [];
  for (let s = -limit; s <= limit; s += octaves ? 12 : 1) candidates.push(s);
  let best = 0;
  let bestCost = Number.POSITIVE_INFINITY;
  for (const s of candidates) {
    // Out-of-range semitones weigh three times more than distance from the comfortable middle.
    const cost = 3 * fit(s) + Math.abs(middle + s - singer.center_midi) + Math.abs(s) * 0.01;
    if (cost < bestCost) {
      bestCost = cost;
      best = s;
    }
  }
  return best;
}
