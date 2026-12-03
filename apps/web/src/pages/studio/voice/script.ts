/**
 * Script mode of the Voice studio, as plain functions (unit-tested in test/voice/script.test.ts): the speakers the
 * script names, the cast the form keeps for them, and the `POST /v1/audio/narrations` request it sends. The parser
 * and the cutting into parts are the server's own (packages/shared/src/speech-script.ts).
 */
import { DEFAULT_LINE_GAP_MS, MAX_CAST, MAX_NARRATION_CHARS, NARRATION_PART_CHARS, NARRATOR, narrationLines, parseSpeechScript, planNarration, speakerKey } from '@moonpie/shared';
import type { NarrationRequest, SpeechCastEntry, SpeechRequest } from '@moonpie/shared';
import { buildSpeechRequest } from '@moonpie/ui/studio';
import type { VoiceControls, VoicePick } from '@moonpie/ui/studio';

export { MAX_NARRATION_CHARS, NARRATOR };

export interface ScriptDraft {
  text: string;
  /** Read `[voice:Name]` and `Name:` (a script); off: one voice reads the whole text (a narration). */
  script: boolean;
  /** Speaker (lower case) -> the voice picked for them. A speaker with none speaks with the narrator's voice. */
  cast: Record<string, VoicePick>;
  gapMs: number;
  /** Play the parts while the rest is still being made. */
  live: boolean;
  name: string;
}

export function emptyDraft(): ScriptDraft {
  return { text: '', script: true, cast: {}, gapMs: DEFAULT_LINE_GAP_MS, live: true, name: '' };
}

export const SCRIPT_EXAMPLE = [
  'The rain had not stopped for three days.',
  '',
  'Ava: Did you hear that?',
  'Ben: Hear what? [pause 400ms] I only hear the rain.',
  'Ava: Exactly. The rain stopped.',
  '',
  '[voice] And for the first time in three days, it was quiet.',
].join('\n');

/** Eight speaker colours, from the theme's chart series (`--mp-series-N`); the narrator is the studio's own colour. */
export function speakerColor(index: number): string {
  return index < 0 ? 'var(--st-kind)' : `var(--mp-series-${(index % 8) + 1})`;
}

export interface ScriptSummary {
  speakers: string[];
  narrator: boolean;
  lines: number;
  parts: number;
  characters: number;
  /** Rough length of the recording, in seconds (about 15 characters a second). */
  seconds: number;
  warnings: string[];
  /** Line count per speaker key ('' = the narrator). */
  linesBy: Record<string, number>;
}

/** What the server will make of this text: the speakers, how many parts, about how long. */
export function summarize(draft: Pick<ScriptDraft, 'text' | 'script' | 'gapMs'>): ScriptSummary {
  const parsed = draft.script ? parseSpeechScript(draft.text) : { lines: narrationLines(draft.text), speakers: [], narrator: true, warnings: [] };
  const parts = planNarration(parsed.lines, { gapMs: draft.gapMs });
  const characters = parts.reduce((n, p) => n + p.text.length, 0);
  const linesBy: Record<string, number> = {};
  for (const line of parsed.lines) {
    const key = line.speaker === null ? '' : speakerKey(line.speaker);
    linesBy[key] = (linesBy[key] ?? 0) + 1;
  }
  const warnings = [...parsed.warnings];
  if (draft.text.length > MAX_NARRATION_CHARS) warnings.push(`Keep it under ${MAX_NARRATION_CHARS.toLocaleString('en')} characters.`);
  return {
    speakers: parsed.speakers,
    narrator: parsed.narrator || parsed.lines.length === 0,
    lines: parsed.lines.length,
    parts: parts.length,
    characters,
    seconds: Math.round(characters / 15 + parts.reduce((n, p) => n + p.pause_after_ms, 0) / 1000),
    warnings,
    linesBy,
  };
}

/** "about 3 min", "about 40 s". */
export function aboutLength(seconds: number): string {
  if (seconds < 60) return `about ${Math.max(1, Math.round(seconds))} s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `about ${minutes} min` : `about ${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** Fields that belong to the whole recording, never to one speaker. */
const WHOLE = new Set(['input', 'response_format', 'sample_rate', 'normalize', 'loudness_lufs', 'trim_silence', 'pad_ms', 'markup', 'seed']);

/**
 * A speaker's cast entry: the form's emotion and settings, for the engine that speaks this voice ("auto": Kokoro for
 * a built-in or a blend, Chatterbox for a clone). A narrator setting that does nothing on that engine (CosyVoice's
 * instruction, say) is sent as null, so the server does not apply it to this speaker.
 */
export function castEntry(pick: VoicePick, controls: VoiceControls, base: SpeechRequest): SpeechCastEntry {
  const own = buildSpeechRequest('x', pick, { ...controls, engine: 'auto' }, null) as unknown as Record<string, unknown>;
  const entry: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(own)) if (!WHOLE.has(key)) entry[key] = value;
  for (const key of Object.keys(base)) if (!WHOLE.has(key) && !(key in entry)) entry[key] = null;
  return entry as SpeechCastEntry;
}

/**
 * The narration request: the form's settings (`base`, built for the narrator like a single take) for everyone, the
 * script, and a cast entry for each speaker who has a voice of their own.
 */
export function buildNarrationRequest(draft: ScriptDraft, base: SpeechRequest, speakers: readonly string[], controls: VoiceControls): NarrationRequest {
  const { input: _input, seed: _seed, ...rest } = base;
  const body: NarrationRequest = { ...rest, input: draft.text.trim(), script: draft.script };
  if (draft.gapMs !== DEFAULT_LINE_GAP_MS) body.gap_ms = draft.gapMs;
  if (draft.name.trim()) body.name = draft.name.trim().slice(0, 80);
  if (draft.script) {
    const cast: Record<string, SpeechCastEntry> = {};
    for (const speaker of speakers.slice(0, MAX_CAST)) {
      const pick = draft.cast[speakerKey(speaker)];
      if (pick && pick.id !== base.voice) cast[speaker] = castEntry(pick, controls, base);
    }
    if (Object.keys(cast).length) body.cast = cast;
  }
  return body;
}

/** Why the draft cannot be sent, or null. */
export function draftProblem(draft: ScriptDraft, summary: ScriptSummary): string | null {
  if (!draft.text.trim()) return 'Write or paste the text to read.';
  if (draft.text.length > MAX_NARRATION_CHARS) return `Keep it under ${MAX_NARRATION_CHARS.toLocaleString('en')} characters.`;
  if (!summary.lines) return 'There is nothing to read: every line is a note (#) or a speaker switch.';
  if (summary.speakers.length > MAX_CAST) return `A script can have at most ${MAX_CAST} speakers.`;
  return null;
}

/** Insert a speaker switch at the caret, on a line of its own. */
export function insertSpeaker(text: string, at: number, name: string): { text: string; caret: number } {
  const a = Math.max(0, Math.min(at, text.length));
  const before = text.slice(0, a);
  const after = text.slice(a);
  const lead = before && !before.endsWith('\n') ? '\n' : '';
  const tag = name ? `${name}: ` : '[voice] ';
  return { text: `${before}${lead}${tag}${after}`, caret: a + lead.length + tag.length };
}

export const PART_CHARS = NARRATION_PART_CHARS;
