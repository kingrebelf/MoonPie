/**
 * The voice library in the mock server (`/v1/audio/voices*`): built-in Kokoro voices, clones and blends with the
 * shapes of packages/shared/src/voice.ts. A multipart upload is not read by the mock transport, so every uploaded
 * or recorded clone "works" (as the avatar mock does); JSON clones (`from_job`) are checked like the server does.
 */
import { EMOTION_PRESETS, KOKORO_LANGUAGES, SPEECH_PARAMS, SPEECH_SAMPLE_RATES, VOICE_ENGINES } from '@moonpie/shared';
import type { BuiltinVoice, VoiceLibraryEntry, VoiceList, VoiceMixPart } from '@moonpie/shared';
import { synthWav } from './media';
import { binary, err, json } from './router';
import type { Router } from './router';

const BUILTINS: [id: string, name: string][] = [
  ['af_heart', 'Heart'], ['af_bella', 'Bella'], ['af_nicole', 'Nicole'], ['af_sarah', 'Sarah'], ['af_sky', 'Sky'], ['am_michael', 'Michael'], ['am_fenrir', 'Fenrir'], ['am_puck', 'Puck'],
  ['bf_emma', 'Emma'], ['bf_isabella', 'Isabella'], ['bm_george', 'George'], ['bm_lewis', 'Lewis'], ['ef_dora', 'Dora'], ['em_alex', 'Alex'], ['ff_siwis', 'Siwis'], ['hf_alpha', 'Alpha'],
  ['if_sara', 'Sara'], ['im_nicola', 'Nicola'], ['pf_dora', 'Dora'], ['pm_alex', 'Alex'],
];
const OPENAI: Record<string, string> = { alloy: 'af_alloy', echo: 'am_echo', fable: 'bm_fable', onyx: 'am_onyx', nova: 'af_nova', shimmer: 'af_sky' };
export const MOCK_VOICE_LIMITS = { max_voices: 30, creates_per_hour: 12, min_seconds: 5, max_seconds: 20, max_upload_bytes: 40 * 1024 * 1024, accepted: ['wav', 'mp3', 'm4a', 'ogg', 'webm', 'flac'] };

const now = (): number => Math.floor(Date.now() / 1000);
const hex = (n: number): string => n.toString(16).padStart(8, '0');
const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const tagsOf = (v: unknown): string[] => (Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : []).map((t) => String(t).trim()).filter(Boolean).slice(0, 12);

export function registerVoices(router: Router): void {
  const library = new Map<string, VoiceLibraryEntry>();
  let seq = 0x3a5c0;
  const urls = (id: string) => ({ preview_url: `/v1/audio/voices/${id}/preview`, ...(id.startsWith('v') ? { sample_url: `/v1/audio/voices/${id}/sample` } : {}) });
  const builtinRows = (): BuiltinVoice[] => BUILTINS.map(([id, name]) => ({ object: 'voice', id, name, language: KOKORO_LANGUAGES[id[0] as string] ?? id[0], gender: id[1] === 'f' ? 'female' : 'male', type: 'builtin', engine: 'kokoro' }));
  const invalid = (message: string, param: string) => err(422, 'invalid_request', message, undefined, param);
  const mixOf = (raw: unknown): VoiceMixPart[] | string => {
    if (!Array.isArray(raw) || raw.length < 2 || raw.length > 3) return 'mix takes 2 or 3 voices';
    const parts = raw.map((p) => ({ voice: String((p as Record<string, unknown>)?.['voice'] ?? ''), weight: Number((p as Record<string, unknown>)?.['weight']) }));
    if (parts.some((p) => !BUILTINS.some(([id]) => id === p.voice))) return 'mix: every voice must be a built-in Kokoro voice';
    if (parts.some((p) => !(p.weight > 0))) return 'mix: every weight must be above 0';
    const total = parts.reduce((s, p) => s + p.weight, 0);
    return parts.map((p) => ({ voice: p.voice, weight: Math.round((p.weight / total) * 1000) / 1000 }));
  };
  const make = (type: 'clone' | 'blend', fields: Partial<VoiceLibraryEntry>): VoiceLibraryEntry => {
    seq += 1;
    const id = `${type === 'clone' ? 'v' : 'b'}${hex(seq)}`;
    const entry: VoiceLibraryEntry = { id, type, engine: type === 'clone' ? 'chatterbox' : 'kokoro', name: 'My voice', description: '', language: '', tags: [], owner: 'you', created_at: now(), updated_at: now(), ...urls(id), ...fields } as VoiceLibraryEntry;
    library.set(id, entry);
    return entry;
  };
  // One voice to start with, as if made for the avatar earlier.
  make('clone', { name: 'Narrator (avatar)', language: 'English', tags: ['avatar'], seconds: 14.2, source: 'call', consent: null });

  router.get('/v1/audio/voices', () => {
    const out: VoiceList = {
      object: 'list',
      data: [...builtinRows(), ...Object.entries(OPENAI).map(([id, kokoro]) => ({ object: 'voice' as const, id, name: id[0]?.toUpperCase() + id.slice(1), alias_of: kokoro }))],
      default: 'af_heart',
      openai: OPENAI,
      response_formats: ['mp3', 'opus', 'aac', 'flac', 'wav', 'pcm'],
      source: 'fallback',
      library: [...library.values()],
      limits: MOCK_VOICE_LIMITS,
      presets: EMOTION_PRESETS,
      params: SPEECH_PARAMS,
      languages: KOKORO_LANGUAGES,
      sample_rates: [...SPEECH_SAMPLE_RATES],
      // IndexTTS-2 is not installed in the mock (its licence gate and greyed-out card can be seen); the rest are.
      engines: VOICE_ENGINES.map((e) => (e.id === 'indextts' ? { ...e, available: false, reason: `${e.label} is not installed on this server` } : { ...e, available: true, reason: null })),
    };
    return json(out);
  });

  router.post('/v1/audio/voices', ({ body }) => {
    const clones = [...library.values()].filter((v) => v.owner === 'you').length;
    if (clones >= MOCK_VOICE_LIMITS.max_voices) return err(409, 'conflict', `You have ${MOCK_VOICE_LIMITS.max_voices} voices, the most one account may keep; delete one first`);
    const multipart = Object.keys(body).length === 0;
    if (!multipart) {
      if (body['consent'] !== true && body['consent'] !== 'true') return invalid('consent: confirm that you have the right to use this voice', 'consent');
      if (!str(body['name'], 40)) return invalid('name is required', 'name');
      if (!body['audio'] && !body['from_job'] && !body['from_call']) return invalid('Send the audio (file or base64), from_job or from_call', 'audio');
    }
    const source = body['from_job'] ? 'job' : body['from_call'] ? 'call' : body['source'] === 'recording' ? 'recording' : 'upload';
    const entry = make('clone', { name: str(body['name'], 40) || 'New voice', description: str(body['description'], 300), language: str(body['language'], 40), tags: tagsOf(body['tags']), seconds: 11.4, source, consent: { given: true, at: now(), by: 'user:owner' } });
    return json({ ...entry, warnings: [] }, 201);
  });

  router.post('/v1/audio/voices/blends', ({ body }) => {
    const name = str(body['name'], 40);
    if (!name) return invalid('name is required', 'name');
    const mix = mixOf(body['mix']);
    if (typeof mix === 'string') return invalid(mix, 'mix');
    const lang = str(body['language'], 1);
    return json(make('blend', { name, description: str(body['description'], 300), tags: tagsOf(body['tags']), mix, language: lang || (mix[0]?.voice[0] ?? 'a') }), 201);
  });

  const find = (id: string | undefined): VoiceLibraryEntry | null => (id ? (library.get(id) ?? null) : null);
  router.get('/v1/audio/voices/:id', ({ params }) => {
    const entry = find(params['id']);
    return entry ? json(entry) : err(404, 'not_found', 'Unknown voice');
  });
  router.patch('/v1/audio/voices/:id', ({ params, body }) => {
    const entry = find(params['id']);
    if (!entry || entry.owner === 'shared') return err(404, 'not_found', 'Unknown voice');
    const next = { ...entry, updated_at: now() };
    if ('name' in body) {
      const name = str(body['name'], 40);
      if (!name) return invalid('name must not be blank', 'name');
      next.name = name;
    }
    if ('description' in body) next.description = str(body['description'], 300);
    if ('language' in body) next.language = str(body['language'], 40);
    if ('tags' in body) next.tags = tagsOf(body['tags']);
    if ('mix' in body) {
      if (entry.type !== 'blend') return invalid('mix: only a blend has a mix', 'mix');
      const mix = mixOf(body['mix']);
      if (typeof mix === 'string') return invalid(mix, 'mix');
      next.mix = mix;
    }
    library.set(entry.id, next);
    return json(next);
  });
  router.delete('/v1/audio/voices/:id', ({ params }) => {
    const entry = find(params['id']);
    if (!entry || entry.owner === 'shared') return err(404, 'not_found', 'Unknown voice');
    library.delete(entry.id);
    return json({ id: entry.id, deleted: true });
  });
  const audio = (id: string, seconds: number) => {
    let seed = 0;
    for (const ch of id) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
    return binary(synthWav(seed, seconds, 'speech').bytes, 'audio/wav');
  };
  router.get('/v1/audio/voices/:id/sample', ({ params }) => {
    const entry = find(params['id']);
    return entry?.type === 'clone' ? audio(entry.id, entry.seconds ?? 8) : err(404, 'not_found', 'Unknown voice');
  });
  router.get('/v1/audio/voices/:id/preview', ({ params }) => {
    const id = params['id'] ?? '';
    if (find(id) || BUILTINS.some(([b]) => b === id)) return audio(id, 2.6);
    return err(404, 'not_found', 'Unknown voice');
  });
}
