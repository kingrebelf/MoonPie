/**
 * Long speech: multi-voice scripts, long narration jobs and streamed speech (docs/VOICE-STUDIO.md, docs/API.md).
 *
 * - `POST /v1/audio/narrations` makes one audio file from a long text (up to MAX_NARRATION_CHARS) or from a script
 *   where lines switch voices, as a background job. The text is cut into parts of at most NARRATION_PART_CHARS
 *   characters (at sentence ends), each part is spoken as its own `/v1/audio/speech` job and the parts are joined.
 * - `POST /v1/audio/speech` with `stream_format: "sse"` sends the audio as it is made (`SpeechStreamEvent`).
 *
 * The script parser lives here so the Voice studio shows the same speakers and parts the server will make.
 */
import type { SpeechFormat, SpeechRequest } from './generators.js';

/** Longest text of one narration job. */
export const MAX_NARRATION_CHARS = 100_000;
/** Longest part one speech job of a narration speaks (under the 4096-character cap of `/v1/audio/speech`). */
export const NARRATION_PART_CHARS = 3500;
/** Most parts one narration is cut into. */
export const MAX_NARRATION_PARTS = 200;
/** Most speakers (cast entries) of one script. */
export const MAX_CAST = 12;
/** Default pause when the speaker changes, and between paragraphs, in ms. */
export const DEFAULT_LINE_GAP_MS = 350;
export const MAX_LINE_GAP_MS = 3000;
/** The name the voice of lines with no speaker goes by (the request's own `voice`). */
export const NARRATOR = 'Narrator';

/**
 * One speaker of a script: a voice id (built-in, OpenAI name, `v…` clone, `b…` blend), or that voice with its own
 * settings (any `/v1/audio/speech` field but `input`, `response_format`, `stream_format`: engine, preset, speed...).
 */
export type SpeechCastEntry = string | ({ voice: string } & Omit<Partial<SpeechRequest>, 'input' | 'response_format' | 'voice'>);

/** `POST /v1/audio/narrations`: answered 202 with the job (`GET /v1/jobs/{id}`); the file is its `result_url`. */
export interface NarrationRequest extends Omit<SpeechRequest, 'input'> {
  /** The text, or the script when `script` is true. 1 to 100,000 characters. */
  input: string;
  /** Read `[voice:Name]` switches and `Name:` line prefixes (default false: one voice reads everything). */
  script?: boolean;
  /** Speaker name -> voice (and settings). Names match case-insensitively; a speaker with no entry uses `voice`. */
  cast?: Record<string, SpeechCastEntry>;
  /** Pause when the speaker changes and between paragraphs, 0 to 3000 ms. Default 350. */
  gap_ms?: number;
  /** Library name of the job. */
  name?: string | null;
}

/** One part of a narration as the job lists it (`meta.narration.parts` of the job object). */
export interface NarrationPart {
  n: number;
  /** The speaker's name as written in the script, or `Narrator`. */
  speaker: string;
  /** First characters of the text, for display. */
  preview: string;
  characters: number;
  state: 'waiting' | 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  /** The speech job that speaks it (hidden; `GET /v1/jobs/{job_id}/result` serves its WAV once it succeeded). */
  job_id: string | null;
}

/** `meta.narration` of a narration job. */
export interface NarrationProgress {
  script: boolean;
  speakers: string[];
  parts: NarrationPart[];
}

/** `POST /v1/audio/speech` with the streaming switch (OpenAI's `stream_format`). */
export interface SpeechStreamRequest extends SpeechRequest {
  /** `sse`: server-sent `speech.audio.delta` events (base64 audio in `response_format`), then `speech.audio.done`. */
  stream_format?: 'audio' | 'sse';
}

/** The events of a `stream_format: "sse"` answer (`data:` JSON; the SSE event name is the same `type`). */
export type SpeechStreamEvent =
  | { type: 'speech.audio.delta'; audio: string; format: SpeechFormat; sample_rate: number; part?: number; parts?: number }
  | { type: 'speech.audio.done'; job_id: string; seed: number | null; duration_s: number | null; streamed: boolean; usage: { input_tokens: number; output_tokens: number; total_tokens: number } }
  | { type: 'error'; error: { message: string; type: string; code: string | null } };

// ---- the script parser ---------------------------------------------------------------------------------------------

/** One line of a script after parsing: who says it (null: the narrator) and the words (speech markup kept). */
export interface ScriptLine {
  speaker: string | null;
  text: string;
  /** 1-based line of the source. */
  line: number;
  /** A blank line (a new paragraph) came before it. */
  paragraph: boolean;
}

export interface ParsedScript {
  lines: ScriptLine[];
  /** Speakers in order of first appearance (as first written), without the narrator. */
  speakers: string[];
  /** Whether any line has no speaker (the narrator's voice reads it). */
  narrator: boolean;
  warnings: string[];
}

const VOICE_TAG = /^\s*\[voice\s*(?::\s*([^\]\n]{0,40}))?\]\s*/i;
// "Name: words" — a name of 1 to 4 capitalised words, then a colon and a space (or the end of the line).
// "http://", "10:30" and "Remember this: ..." are not names.
const NAME_PREFIX = /^\s*([\p{Lu}\p{Lo}][\p{L}\p{N}'’._-]*(?: [\p{Lu}\p{Lo}\p{N}][\p{L}\p{N}'’._-]*){0,3})\s*:(?=\s|$)\s*/u;

/** A speaker name as written, tidied (spaces collapsed, at most 32 characters). */
export function cleanSpeaker(name: string): string {
  return name.replace(/\s+/g, ' ').trim().slice(0, 32);
}

/** The key names are compared by. */
export const speakerKey = (name: string): string => cleanSpeaker(name).toLowerCase();

/**
 * Parse a script. A line `[voice:Name]` (alone or before words) switches to that speaker until the next switch;
 * `[voice]` goes back to the narrator. A line starting `Name:` is said by Name, and so are the lines after it until
 * another speaker is named. Lines starting `#` are notes and are not read. Blank lines start a new paragraph. The
 * narrator's own name (`Narrator:`) is the narrator.
 */
export function parseSpeechScript(text: string): ParsedScript {
  const lines: ScriptLine[] = [];
  const order: string[] = [];
  const seen = new Set<string>();
  const warnings: string[] = [];
  let current: string | null = null;
  let paragraph = false;
  let narrator = false;
  const use = (name: string): string | null => {
    const clean = cleanSpeaker(name);
    if (!clean || speakerKey(clean) === speakerKey(NARRATOR)) return null;
    const key = speakerKey(clean);
    if (!seen.has(key)) {
      seen.add(key);
      order.push(clean);
    }
    return order.find((entry) => speakerKey(entry) === key) ?? clean;
  };
  const source = text.replace(/\r\n?/g, '\n').split('\n');
  source.forEach((raw, index) => {
    let rest = raw;
    if (!rest.trim()) {
      paragraph = lines.length > 0;
      return;
    }
    if (/^\s*#/.test(rest)) return;
    const tag = VOICE_TAG.exec(rest);
    if (tag) {
      current = tag[1] && tag[1].trim() ? use(tag[1]) : null;
      rest = rest.slice(tag[0].length);
    } else {
      const named = NAME_PREFIX.exec(rest);
      if (named && named[1]) {
        current = use(named[1]);
        rest = rest.slice(named[0].length);
      }
    }
    const words = rest.trim();
    if (!words) return;
    if (current === null) narrator = true;
    lines.push({ speaker: current, text: words, line: index + 1, paragraph });
    paragraph = false;
  });
  if (order.length > MAX_CAST) warnings.push(`A script can have at most ${MAX_CAST} speakers; this one has ${order.length}.`);
  return { lines, speakers: order, narrator, warnings };
}

// ---- cutting into parts --------------------------------------------------------------------------------------------

/** One job's worth of a narration: a speaker's consecutive words, at most NARRATION_PART_CHARS long. */
export interface NarrationChunk {
  speaker: string | null;
  text: string;
  /** Pause after this part, in ms (the gap when the speaker or paragraph changes, else a short sentence pause). */
  pause_after_ms: number;
}

const SENTENCE_END = /(?<=[.!?…。！？])["'”’)\]]*\s+|\n+/u;

/** Cut a text into pieces of at most `limit` characters at sentence ends (then spaces), packed as full as fits. */
export function splitForSpeech(text: string, limit = NARRATION_PART_CHARS): string[] {
  const pieces: string[] = [];
  for (const raw of text.split(SENTENCE_END)) {
    let sentence = (raw ?? '').trim();
    while (sentence.length > limit) {
      let cut = sentence.lastIndexOf(' ', limit);
      if (cut <= limit / 2) cut = limit;
      pieces.push(sentence.slice(0, cut).trim());
      sentence = sentence.slice(cut).trim();
    }
    if (sentence) pieces.push(sentence);
  }
  const chunks: string[] = [];
  for (const piece of pieces) {
    const last = chunks.length - 1;
    if (last >= 0 && (chunks[last] as string).length + 1 + piece.length <= limit) chunks[last] = `${chunks[last]} ${piece}`;
    else chunks.push(piece);
  }
  return chunks;
}

/**
 * The parts a narration is spoken in: lines of one speaker in a row are spoken together (up to `limit` characters);
 * a change of speaker or a new paragraph gets `gapMs` of silence, parts of one passage `partPauseMs`.
 */
export function planNarration(lines: readonly ScriptLine[], options: { limit?: number; gapMs?: number; partPauseMs?: number } = {}): NarrationChunk[] {
  const limit = options.limit ?? NARRATION_PART_CHARS;
  const gap = options.gapMs ?? DEFAULT_LINE_GAP_MS;
  const small = options.partPauseMs ?? 160;
  // Passages: runs of lines with the same speaker and no paragraph break between them.
  const passages: { speaker: string | null; text: string }[] = [];
  for (const line of lines) {
    const last = passages[passages.length - 1];
    if (last && last.speaker === line.speaker && !line.paragraph) last.text += `\n${line.text}`;
    else passages.push({ speaker: line.speaker, text: line.text });
  }
  const out: NarrationChunk[] = [];
  passages.forEach((passage, index) => {
    const parts = splitForSpeech(passage.text, limit);
    parts.forEach((text, n) => {
      const lastOfPassage = n === parts.length - 1;
      const lastOfAll = lastOfPassage && index === passages.length - 1;
      out.push({ speaker: passage.speaker, text, pause_after_ms: lastOfAll ? 0 : lastOfPassage ? gap : small });
    });
  });
  return out;
}

/** The plain narration (no script): the whole text read by the narrator, paragraphs kept. */
export function narrationLines(text: string): ScriptLine[] {
  const out: ScriptLine[] = [];
  let paragraph = false;
  text.replace(/\r\n?/g, '\n').split('\n').forEach((raw, index) => {
    if (!raw.trim()) {
      paragraph = out.length > 0;
      return;
    }
    out.push({ speaker: null, text: raw.trim(), line: index + 1, paragraph });
    paragraph = false;
  });
  return out;
}

/** The cast entry for a speaker (names compare case-insensitively), or undefined. */
export function castEntryFor(cast: Record<string, SpeechCastEntry> | undefined, speaker: string | null): SpeechCastEntry | undefined {
  if (!cast) return undefined;
  const key = speakerKey(speaker ?? NARRATOR);
  for (const [name, entry] of Object.entries(cast)) if (speakerKey(name) === key) return entry;
  return undefined;
}
