import { VoiceScriptRequestSchema, readingSeconds, type VoiceScript, type VoiceScriptStyle } from '@moonpie/shared';
import type { Principal } from '../../auth/principal.js';
import type { AppContext } from '../../context.js';
import { ApiError } from '../../http/errors.js';
import { gatewayTeacher } from './index.js';
import { parseJsonObject, type TeacherCall } from './synth.js';

/**
 * Reading scripts for voice profiles (`POST /v1/audio/voices/scripts`, docs/VOICE-PROFILES.md "Speech voice models"):
 * the chat model writes lines that cover the sounds of the language, questions, exclamations, numbers and names, in
 * the style the voice will be used for. The person reads them in the guided recorder; each take's transcript is checked
 * against its line (the `read` task's word error rate), so the speech model learns from matching text and audio.
 */

const STYLE_HINT: Record<VoiceScriptStyle, string> = {
  mixed: 'a mix: everyday statements, questions, exclamations, a few longer descriptive sentences, numbers, dates and names',
  conversation: 'natural conversational lines, as if talking to a friend or answering a phone call, with questions and short reactions',
  narration: 'audiobook-style narration: descriptive sentences of different lengths, a little dialogue, calm and clear',
  expressive: 'lines with clear emotions: happy, surprised, worried, annoyed, tender, excited (say the emotion in the note, not in the line)',
};

const LINES_PER_MINUTE = 12;

export function scriptMessages(input: { lines: number; style: VoiceScriptStyle; topic?: string | undefined; language: string }, already: readonly string[] = []): { role: 'system' | 'user'; content: string }[] {
  return [
    { role: 'system', content: 'You write recording scripts for building a voice model of one person. Answer with ONE JSON object: {"lines": [{"text": "...", "note": "..." or null}]}.' },
    {
      role: 'user',
      content: [
        `Write ${input.lines} lines for one person to read aloud in ${input.language}.`,
        `Style: ${STYLE_HINT[input.style]}.`,
        input.topic ? `The voice will mostly be used for: ${input.topic}. Lean the lines that way, but keep variety.` : '',
        'Rules: 6 to 25 words a line; between them cover every sound of the language (rare consonant clusters too); vary sentence length and punctuation; no tongue twisters, no lists, no brand names, nothing offensive or personal; spell numbers the way they should be read. "note" is an optional short reading hint (emotion, pace), else null.',
        already.length ? `Do not repeat these lines:\n${already.slice(-30).map((l) => `- ${l}`).join('\n')}` : '',
      ].filter(Boolean).join('\n'),
    },
  ];
}

export function parseScript(answer: string): { text: string; note: string | null }[] {
  const parsed = parseJsonObject(answer);
  const list = Array.isArray(parsed?.lines) ? parsed.lines : [];
  const out: { text: string; note: string | null }[] = [];
  for (const entry of list) {
    const text = typeof entry === 'string' ? entry : entry && typeof entry === 'object' && typeof (entry as { text?: unknown }).text === 'string' ? (entry as { text: string }).text : '';
    const clean = text.replace(/\s+/g, ' ').trim();
    const words = clean.split(' ').filter(Boolean).length;
    if (words < 3 || words > 40) continue;
    const note = entry && typeof entry === 'object' && typeof (entry as { note?: unknown }).note === 'string' ? ((entry as { note: string }).note.trim().slice(0, 80) || null) : null;
    if (!out.some((line) => line.text.toLowerCase() === clean.toLowerCase())) out.push({ text: clean.slice(0, 300), note });
  }
  return out;
}

/** Ask the teacher in batches of at most 30 lines until about `minutes` of reading is written. */
export async function writeVoiceScript(teacher: TeacherCall, body: unknown, model: string, signal: AbortSignal): Promise<VoiceScript> {
  const parsed = VoiceScriptRequestSchema.safeParse(body ?? {});
  if (!parsed.success) throw new ApiError(400, 'invalid_request', parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
  const input = parsed.data;
  const wanted = Math.max(4, Math.round(input.minutes * LINES_PER_MINUTE));
  const lines: { text: string; note: string | null }[] = [];
  for (let round = 0; round < 6 && lines.length < wanted && !signal.aborted; round += 1) {
    const ask = Math.min(30, wanted - lines.length);
    const answer = await teacher(scriptMessages({ lines: ask, style: input.style, topic: input.topic, language: input.language }, lines.map((l) => l.text)), { maxTokens: 4000, temperature: 0.9, signal });
    const fresh = parseScript(answer).filter((line) => !lines.some((l) => l.text.toLowerCase() === line.text.toLowerCase()));
    if (!fresh.length) break;
    lines.push(...fresh.slice(0, wanted - lines.length));
  }
  if (!lines.length) throw new ApiError(502, 'upstream_error', 'The chat model wrote no usable lines; try again or pick another model');
  return { lines, seconds: lines.reduce((sum, line) => sum + readingSeconds(line.text), 0), model };
}

/** The route's handler: the teacher is the chosen chat model (or the default one), called as the caller. */
export async function voiceScript(ctx: AppContext, principal: Principal, body: unknown, signal: AbortSignal): Promise<VoiceScript> {
  const asked = body && typeof body === 'object' && typeof (body as { model?: unknown }).model === 'string' ? (body as { model: string }).model : null;
  const model = asked ?? ctx.models.defaultModel()?.id;
  if (!model) throw new ApiError(503, 'model_unavailable', 'No chat model is set up to write the script');
  ctx.llm.admit(principal, model, 'batch');
  return writeVoiceScript(gatewayTeacher(ctx, principal, model), body, model, signal);
}
