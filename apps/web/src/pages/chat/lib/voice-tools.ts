/**
 * Voices for the chat media tools (the browser's counterpart of `packages/harness/src/tools/media/voices.ts`):
 * `list_voices`, `generate_speech` with a voice of the user's library, and singing a song in a cloned voice
 * (`generate_music` `singer_voice`, `voice_swap` = `POST /v1/music/voice`). A voice may be named by id or by the name
 * the user gave it; `GET /v1/audio/voices` lists only the user's own voices and shared ones.
 */
import type { CapabilityEntry, MediaLicense, VoiceList, VoiceLibraryEntry } from '@moonpie/shared';

type Dict = Record<string, unknown>;

/** `v` + 8 hex digits: a clone; `b` + 8 hex digits: a Kokoro blend. */
export const LIBRARY_VOICE_ID = /^[vb][0-9a-f]{8}$/;
const BUILTIN_VOICE_ID = /^[a-z]{2}_[a-z0-9_]{1,40}$/;

/** The speech engines `/v1/audio/speech` knows (`VOICE_ENGINES`). */
export const SPEECH_ENGINE_IDS = ['kokoro', 'chatterbox', 'chatterbox_mtl', 'cosyvoice', 'indextts'] as const;

export interface ChatVoice {
  id: string;
  name: string;
  type: 'builtin' | 'clone' | 'blend';
}

/** Songs can be sung in a library voice: the music schema offers `singer_voice` (the voice-swap model is installed). */
export function canSing(music: CapabilityEntry | undefined): boolean {
  const props = (music?.job_schema as { properties?: Dict } | undefined)?.properties;
  return !!props && 'singer_voice' in props;
}

const fromLibrary = (v: VoiceLibraryEntry): ChatVoice => ({ id: v.id, name: v.name || v.id, type: v.type });

/**
 * A voice by id, exact name (any case) or a part of a library name only one voice has. Without a listing (no voice
 * scope) the reference goes to the server as it is. Throws an Error whose message the model can act on.
 */
export function resolveChatVoice(list: VoiceList | null, ref: string): ChatVoice {
  const wanted = ref.trim();
  if (!list) return { id: wanted, name: wanted, type: LIBRARY_VOICE_ID.test(wanted) ? (wanted.startsWith('v') ? 'clone' : 'blend') : 'builtin' };
  const lower = wanted.toLowerCase();
  const library = list.library ?? [];
  const byId = library.find((v) => v.id === wanted);
  if (byId) return fromLibrary(byId);
  const named = library.filter((v) => v.name.trim().toLowerCase() === lower);
  if (named.length === 1) return fromLibrary(named[0]!);
  if (named.length > 1) throw new Error(`Several voices are called "${wanted}" (${named.map((v) => v.id).join(', ')}): give the id.`);
  const builtin = list.data.find((v) => v.id === wanted) ?? list.data.find((v) => v.id.toLowerCase() === lower || (v.name ?? '').toLowerCase() === lower);
  if (builtin) return { id: builtin.id, name: builtin.name ?? builtin.id, type: 'builtin' };
  if (LIBRARY_VOICE_ID.test(wanted)) throw new Error(`There is no voice ${wanted} in your voice library. Call list_voices.`);
  const partial = lower.length >= 3 ? library.filter((v) => v.name.toLowerCase().includes(lower)) : [];
  if (partial.length === 1) return fromLibrary(partial[0]!);
  if (BUILTIN_VOICE_ID.test(wanted)) return { id: wanted, name: wanted, type: 'builtin' };
  throw new Error(`No voice called "${wanted}". Call list_voices to see the voices you can use.`);
}

/** Only a cloned voice (made from a recording) can sing. */
export function requireSinger(voice: ChatVoice): ChatVoice {
  if (voice.type === 'clone') return voice;
  throw new Error(`${voice.name} is ${voice.type === 'blend' ? 'a blend of built-in voices' : 'a built-in voice'}: songs can only be sung in a cloned voice of the voice library. Call list_voices.`);
}

/** Why a speech engine cannot speak a voice, or null when it can. */
export function engineProblem(voice: ChatVoice, engine: string | undefined): string | null {
  if (!engine) return null;
  if (voice.type === 'clone' && engine === 'kokoro') return `${voice.name} is a cloned voice: Kokoro cannot speak it. Leave "engine" out.`;
  if (voice.type !== 'clone' && engine === 'indextts') return 'IndexTTS-2 speaks only cloned voices of the library.';
  if (voice.type === 'blend' && engine !== 'kokoro') return `${voice.name} is a blend of Kokoro voices: leave "engine" out.`;
  return null;
}

/** What `list_voices` tells the model: short, with the ids it needs. */
export function voicesAnswer(list: VoiceList, options: { show?: string; language?: string; canSing?: boolean } = {}): Dict {
  const show = options.show === 'library' || options.show === 'builtin' ? options.show : 'all';
  const want = options.language?.trim().toLowerCase();
  const out: Dict = {};
  if (show !== 'builtin') {
    out['library'] = (list.library ?? []).map((v) => ({
      id: v.id, name: v.name, type: v.type, engine: v.engine,
      ...(v.language ? { language: v.language } : {}), ...(v.tags?.length ? { tags: v.tags } : {}),
      ...(v.type === 'clone' && options.canSing ? { can_sing: true } : {}),
    }));
  }
  if (show !== 'library') {
    const builtin: Record<string, string[]> = {};
    for (const v of list.data) {
      if (v.alias_of || (want && !(v.language ?? '').toLowerCase().includes(want))) continue;
      const key = v.language || 'other';
      (builtin[key] ??= []).push(v.id);
    }
    out['builtin'] = builtin;
    out['default'] = list.default;
  }
  if (list.engines?.length) out['engines'] = list.engines.map((e) => ({ id: e.id, available: e.available, clones: e.clones, ...(e.commercial_use === 'no' ? { commercial_use: false } : {}) }));
  out['hint'] = 'Pass a voice to generate_speech by id or name.' + (options.canSing ? ' A cloned voice can also sing: generate_music singer_voice, or voice_swap on a finished song.' : '');
  return out;
}

/** The schema fields of singing in a voice (`voice_` prefixed on generate_music, bare on voice_swap). */
export function singProps(prefix: '' | 'voice_'): Dict {
  return {
    [`${prefix}similarity`]: { type: 'number', minimum: 0, maximum: 1, description: 'How close to the voice, 0-1 (default 0.7).' },
    [`${prefix}pitch`]: { description: '"auto" (default, stays in key) or -12..12 semitones.', anyOf: [{ type: 'string', enum: ['auto'] }, { type: 'integer', minimum: -12, maximum: 12 }] },
    [`${prefix}quality`]: { type: 'string', enum: ['fast', 'high'], description: 'high (default) or fast.' },
  };
}

/** The singing settings of a call, validated (anything out of range is dropped and the server default used). */
export function singOptions(args: Dict, prefix: '' | 'voice_'): { similarity?: number; pitch?: 'auto' | number; quality?: 'fast' | 'high' } {
  const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined);
  const similarity = num(args[`${prefix}similarity`]);
  const rawPitch = args[`${prefix}pitch`];
  const pitch = rawPitch === 'auto' ? 'auto' : num(rawPitch);
  const quality = args[`${prefix}quality`];
  return {
    ...(similarity !== undefined && similarity >= 0 && similarity <= 1 ? { similarity } : {}),
    ...(pitch === 'auto' ? { pitch } : pitch !== undefined && Math.abs(Math.round(pitch)) <= 12 ? { pitch: Math.round(pitch) } : {}),
    ...(quality === 'fast' || quality === 'high' ? { quality } : {}),
  };
}

/** A song sung again in a library voice keeps the licence of the song it came from. */
export function swapLicense(params: Dict | undefined): MediaLicense {
  const commercial = params?.['commercial_use'] === true;
  const name = typeof params?.['license'] === 'string' && params['license'] ? (params['license'] as string) : "the source song's licence";
  return { engine: 'voice', name, commercial_use: commercial, note: `Keeps the licence of the song it was made from${commercial ? '' : ' (NOT for commercial use)'}. Only use voices you have the right to use.` };
}
