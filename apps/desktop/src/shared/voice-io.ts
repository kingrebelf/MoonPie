/**
 * Dictation and read-aloud in the desktop app (docs/DESKTOP.md, "Talk and listen"): the IPC channels and the pure
 * helpers both sides share.
 *
 * - `voice.transcribe`: the renderer records the microphone (MediaRecorder, the same permission the Voice tab uses
 *   for cloning) and hands the bytes to main, which posts them as multipart to the server's OpenAI-compatible
 *   `POST /v1/audio/transcriptions` and answers with the text.
 * - `voice.readAloud`: one piece of an answer turned into speech by `POST /v1/audio/speech`; the renderer plays the
 *   bytes from a `blob:` URL (the window's CSP allows `media-src blob:`). Long answers are read piece by piece.
 *
 * The renderer never talks to the network and never sees the key; the handlers live in `main/voice-io.ts`.
 */
import { z } from 'zod';
import type { MediaBytes } from './media.js';

interface ChannelDef<S extends z.ZodType, R> {
  schema: S;
  readonly __res?: R;
}
function ch<R>() {
  return <S extends z.ZodType>(schema: S): ChannelDef<S, R> => ({ schema });
}

/** OpenAI's upload limit for a transcription; a two-minute dictation is far below it. */
export const DICTATION_MAX_BYTES = 25 * 1024 * 1024;
/** The longest dictation the mic button records before it stops by itself. */
export const DICTATION_MAX_SECONDS = 120;
/** The longest piece of text sent to the speech route at once (the route takes up to 4096 characters). */
export const READ_ALOUD_CHUNK = 1200;
/** At most this many pieces are read from one message (about 20 minutes of speech). */
export const READ_ALOUD_MAX_CHUNKS = 20;

/**
 * Which server a request goes to, and with which incognito header: a session's (its own server, incognito when the
 * session is), the Studio's (incognito while its switch is on), or a plain server (default: the active one).
 */
const TargetSchema = {
  sessionId: z.string().min(1).max(200).optional(),
  serverId: z.string().min(1).max(200).nullable().optional(),
  studio: z.boolean().optional(),
};
export type VoiceTarget = { sessionId?: string | undefined; serverId?: string | null | undefined; studio?: boolean | undefined };

/** An ISO-639 language code with an optional region (`en`, `pt-BR`); the server detects the language without it. */
const LanguageSchema = z.string().regex(/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/, 'not a language code');

export const TranscribeRequestSchema = z
  .object({
    audio: z
      .object({
        data: z
          .custom<Uint8Array>((v) => v instanceof Uint8Array, 'the recording must be bytes')
          .refine((d) => d.byteLength > 0, 'the recording is empty')
          .refine((d) => d.byteLength <= DICTATION_MAX_BYTES, `the recording is larger than ${DICTATION_MAX_BYTES / 1024 / 1024} MB`),
        mime: z.string().max(120).regex(/^[\w.+-]+\/[\w.+-]+(;.*)?$|^$/, 'not a media type'),
        name: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .refine((n) => !/[/\\\0]/.test(n), 'a file name, not a path'),
      })
      .strict(),
    language: LanguageSchema.optional(),
    /** Words the speaker is likely to use (names, jargon): OpenAI's `prompt` field. */
    prompt: z.string().max(1000).optional(),
    ...TargetSchema,
  })
  .strict();
export type TranscribeRequest = z.output<typeof TranscribeRequestSchema>;

export const ReadAloudRequestSchema = z
  .object({
    /** One piece of plain text (see `speakableText` and `speechChunks`). */
    text: z.string().trim().min(1).max(4096),
    /** A voice id; the server's default voice when left out. */
    voice: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/, 'not a voice id').optional(),
    speed: z.number().min(0.5).max(2).optional(),
    ...TargetSchema,
  })
  .strict();
export type ReadAloudRequest = z.output<typeof ReadAloudRequestSchema>;

export interface TranscribeResult {
  text: string;
  /** The language the server heard (when it says), e.g. `en`. */
  language: string | null;
  /** Length of the recording in seconds (when the server says). */
  durationS: number | null;
  /** Round trip measured in main. */
  ms: number;
}

export type ReadAloudResult = MediaBytes & { voice: string };

export const voiceIoApi = {
  /** A recording turned into text by the server (`POST /v1/audio/transcriptions`, multipart). */
  'voice.transcribe': ch<TranscribeResult>()(TranscribeRequestSchema),
  /** One piece of text spoken by the server (`POST /v1/audio/speech`); the bytes come back for a `blob:` URL. */
  'voice.readAloud': ch<ReadAloudResult>()(ReadAloudRequestSchema),
} as const;
export type VoiceIoChannel = keyof typeof voiceIoApi;

/* ---------------------------------------------------------------- helpers */

/** The text of a transcription answer: `json`/`verbose_json` (`{ text }`) or a plain-text body. Pure. */
export function transcriptOf(body: unknown): { text: string; language: string | null; durationS: number | null } {
  if (typeof body === 'string') return { text: body.trim(), language: null, durationS: null };
  if (!body || typeof body !== 'object') return { text: '', language: null, durationS: null };
  const b = body as { text?: unknown; language?: unknown; duration?: unknown; segments?: unknown };
  let text = typeof b.text === 'string' ? b.text : '';
  if (!text && Array.isArray(b.segments)) text = b.segments.map((s) => (s && typeof s === 'object' && typeof (s as { text?: unknown }).text === 'string' ? (s as { text: string }).text : '')).join(' ');
  return {
    text: text.replace(/\s+/g, ' ').trim(),
    language: typeof b.language === 'string' && b.language ? b.language : null,
    durationS: typeof b.duration === 'number' && Number.isFinite(b.duration) ? b.duration : null,
  };
}

/** Put dictated words into a box: after what is there, with one space between (or a new line after a new line). Pure. */
export function insertDictation(current: string, spoken: string): string {
  const words = spoken.trim();
  if (!words) return current;
  if (!current.trim()) return words;
  if (/\n\s*$/.test(current)) return `${current.replace(/[ \t]+$/, '')}${words}`;
  return `${current.replace(/\s+$/, '')} ${words}`;
}

/**
 * A Markdown answer as it should be read out: code blocks, tables' rules, link targets, HTML and formatting marks
 * left out, so the voice says the words and not the punctuation. Pure.
 */
export function speakableText(markdown: string): string {
  let t = markdown.replace(/\r\n?/g, '\n');
  t = t.replace(/^(```|~~~)[^\n]*\n[\s\S]*?(?:^\1[^\n]*$|(?![\s\S]))/gm, '\n(code block skipped)\n');
  t = t.replace(/<[^>\n]+>/g, ' ');
  t = t.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  t = t.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  t = t.replace(/\bhttps?:\/\/[^\s)]+/g, 'a link');
  t = t.replace(/`([^`\n]+)`/g, '$1');
  t = t.replace(/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/gm, '');
  t = t.replace(/^\s*\|(.*)\|\s*$/gm, (_m, row: string) => `${row.split('|').map((c) => c.trim()).filter(Boolean).join(', ')}.`);
  t = t.replace(/^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/gm, (_m, h: string) => (/[.!?:]$/.test(h) ? h : `${h}.`));
  t = t.replace(/^\s*>\s?/gm, '');
  t = t.replace(/^\s*(?:[-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?/gm, '');
  t = t.replace(/^\s*([-*_])(\s*\1){2,}\s*$/gm, '');
  t = t.replace(/(\*\*|__|~~)(.+?)\1/g, '$2');
  t = t.replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,;:!?]|$)/gm, '$1$2');
  t = t.replace(/[ \t]+/g, ' ');
  t = t.replace(/ *\n */g, '\n').replace(/\n{2,}/g, '\n\n');
  return t.trim();
}

/**
 * Text cut into pieces of at most `max` characters for the speech route, at paragraph or sentence ends where it can
 * (at a space otherwise), at most `maxChunks` of them. Pure.
 */
export function speechChunks(text: string, max = READ_ALOUD_CHUNK, maxChunks = READ_ALOUD_MAX_CHUNKS): { chunks: string[]; truncated: boolean } {
  const sentences = text
    .split(/\n{2,}/)
    .flatMap((p) => p.replace(/\n/g, ' ').match(/[^.!?…]+(?:[.!?…]+["')\]]*|$)\s*/g) ?? [])
    .map((s) => s.trim())
    .filter(Boolean);
  const chunks: string[] = [];
  let cur = '';
  const push = () => {
    if (cur.trim()) chunks.push(cur.trim());
    cur = '';
  };
  for (let s of sentences) {
    while (s.length > max) {
      push();
      const cut = s.lastIndexOf(' ', max);
      const at = cut > max / 2 ? cut : max;
      chunks.push(s.slice(0, at).trim());
      s = s.slice(at).trim();
    }
    if (cur && cur.length + 1 + s.length > max) push();
    cur = cur ? `${cur} ${s}` : s;
  }
  push();
  const kept = chunks.filter(Boolean);
  return { chunks: kept.slice(0, maxChunks), truncated: kept.length > maxChunks };
}

/** "0:07", "1:42": the dictation timer. Pure. */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
