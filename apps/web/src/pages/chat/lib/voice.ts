/**
 * Voice in the chat: dictation (microphone -> `POST /v1/audio/transcriptions` -> text in the message box) and read
 * aloud (an answer -> `POST /v1/audio/speech` -> played). The pure parts live here so they can be tested.
 */

/** Longest dictation: the recording stops by itself after this long. */
export const DICTATION_MAX_MS = 5 * 60_000;
/** `/v1/audio/speech` takes at most this many characters. */
export const SPEECH_MAX_CHARS = 4096;

export interface VoiceAccess {
  /** The mic button is shown and works. */
  dictate: boolean;
  /** The speaker button is shown on answers. */
  readAloud: boolean;
  /** Why dictation is not offered, for a tooltip; null when it is. */
  reason: string | null;
}

/**
 * Pure: what voice features the chat offers. Both need the voice generator (installed and allowed: the `voice`
 * scope); dictation also needs a browser that can record (MediaRecorder and a microphone API, which browsers only
 * give to https pages and localhost).
 */
export function voiceAccess(kinds: readonly string[], canRecord: boolean): VoiceAccess {
  const voice = kinds.includes('voice');
  if (!voice) return { dictate: false, readAloud: false, reason: 'Dictation needs the voice worker and the voice scope.' };
  if (!canRecord) return { dictate: false, readAloud: true, reason: 'This browser cannot record here (microphones need https or localhost).' };
  return { dictate: true, readAloud: true, reason: null };
}

/** Whether this browser can record from a microphone at all. */
export function browserCanRecord(): boolean {
  return typeof window !== 'undefined' && typeof window.MediaRecorder === 'function' && typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getUserMedia === 'function';
}

/** Dictated text joined to what is already in the box: one space between, none at the start. */
export function joinDictation(current: string, heard: string): string {
  const said = heard.trim();
  if (!said) return current;
  if (!current.trim()) return said;
  return /\s$/.test(current) ? `${current}${said}` : `${current} ${said}`;
}

/**
 * An answer as plain text to read aloud: code blocks, tables, pictures, link targets and Markdown marks are left out,
 * so the voice says the words and not the punctuation. Cut at a sentence end before `max` characters.
 */
export function speakableText(markdown: string, max = SPEECH_MAX_CHARS): string {
  let text = markdown
    .replace(/```[\s\S]*?(```|$)/g, ' (code) ')
    .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*([-*+]|\d+[.)])\s+/gm, '')
    .replace(/^\s*\|?\s*:?-{3,}.*$/gm, '')
    .replace(/\|/g, ', ')
    .replace(/(\*\*|__|~~)(.+?)\1/g, '$2')
    .replace(/(^|[\s(])[*_](\S[^*_]*?)[*_](?=[\s).,!?;:]|$)/g, '$1$2')
    .replace(/^\s*([-*_]\s*){3,}$/gm, '')
    .replace(/\n{2,}/g, '. ')
    .replace(/\s+/g, ' ')
    .replace(/(\.\s*){2,}/g, '. ')
    .replace(/^[\s.,]+/, '')
    .trim();
  if (text.length <= max) return text;
  text = text.slice(0, max);
  const end = Math.max(text.lastIndexOf('. '), text.lastIndexOf('! '), text.lastIndexOf('? '));
  return end > max * 0.5 ? text.slice(0, end + 1) : text.replace(/\s+\S*$/, '');
}

/** `m:ss` for the recording timer. */
export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
