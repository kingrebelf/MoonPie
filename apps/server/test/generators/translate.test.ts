import { afterAll, afterEach, beforeAll, describe, expect, it, vi, type MockInstance } from 'vitest';
import { ACE_STEP_LANGUAGES, CHATTERBOX_MTL_LANGUAGES, countSyllables, type VoiceEngine } from '@moonpie/shared';
import {
  TranslateService, cleanSpeech, parseSegmentTranslation, segmentMessages, lyricLines, lyricsTranslateMessages, parseLyricsTranslation, songPlanFor, songTargets, speechEngineFor,
  speechMessages, speechTargets,
} from '../../src/generators/translate.js';
import type { Api } from '../../src/generators/api.js';
import type { JobRecord } from '../../src/generators/jobs.js';
import { fakeModel, machineModels, startGenServer, waitJob, type GenServer } from './helpers.js';

/** Translate (docs/TRANSLATE.md): a clip or song made again in another language, as a new job. */

const all = (): boolean => true;
const only = (...engines: string[]) => (engine: string): boolean => engines.includes(engine);

describe('speech plan (pure)', () => {
  it('keeps a cloned voice on a cloning engine that speaks the language', () => {
    const es = speechEngineFor({ engine: 'chatterbox', voiceType: 'clone' }, 'es', all);
    expect(es).toMatchObject({ engine: 'chatterbox_mtl', go_between: true, name: 'Spanish' });
    expect(es?.note).toMatch(/Chatterbox cannot speak Spanish: Chatterbox Multilingual speaks it in the same cloned voice/);
    // CosyVoice speaks French itself; its own instruction setting stays.
    expect(speechEngineFor({ engine: 'cosyvoice', voiceType: 'clone' }, 'fr', all)).toMatchObject({ engine: 'cosyvoice', go_between: false, note: null });
    // IndexTTS-2 speaks only Chinese and English: German goes to Chatterbox Multilingual, without its emotion sliders.
    const de = speechEngineFor({ engine: 'indextts', voiceType: 'clone' }, 'de', all);
    expect(de).toMatchObject({ engine: 'chatterbox_mtl', go_between: true });
    expect(de?.note).toMatch(/Emotion settings of the original engine are left out/);
    // Kokoro never speaks a clone; a language nobody clones in is not offered.
    expect(speechEngineFor({ engine: 'chatterbox', voiceType: 'clone' }, 'vi', all)).toBeNull();
  });

  it('a built-in voice uses its engine when it can, a stand-in otherwise', () => {
    expect(speechEngineFor({ engine: 'kokoro', voiceType: 'builtin' }, 'es', all)).toMatchObject({ engine: 'kokoro', go_between: false });
    expect(speechEngineFor({ engine: 'kokoro', voiceType: 'builtin' }, 'de', all)).toMatchObject({ engine: 'chatterbox_mtl', go_between: true });
    // A blend is made of Kokoro voices: only Kokoro's languages.
    expect(speechEngineFor({ engine: 'kokoro', voiceType: 'blend' }, 'de', all)).toBeNull();
    expect(speechEngineFor({ engine: 'kokoro', voiceType: 'blend' }, 'fr', all)).toMatchObject({ engine: 'kokoro' });
  });

  it('only installed engines count, and a requested engine must be able to', () => {
    expect(speechEngineFor({ engine: 'chatterbox', voiceType: 'clone' }, 'ja', only('chatterbox'))).toBeNull();
    expect(speechEngineFor({ engine: 'chatterbox', voiceType: 'clone' }, 'fr', all, 'cosyvoice')).toMatchObject({ engine: 'cosyvoice' });
    expect(speechEngineFor({ engine: 'chatterbox', voiceType: 'clone' }, 'fr', all, 'kokoro')).toBeNull();
    expect(() => speechEngineFor({ engine: 'chatterbox', voiceType: 'clone' }, 'fr', all, 'espeak')).toThrow(/engine must be one of/);
  });

  it('lists every language a cloned voice can be spoken in, minus its own', () => {
    const targets = speechTargets({ engine: 'chatterbox', voiceType: 'clone' }, all, 'en');
    expect(targets.map((t) => t.language).sort()).toEqual(Object.keys(CHATTERBOX_MTL_LANGUAGES).filter((c) => c !== 'en').sort());
    expect(targets.find((t) => t.language === 'fr')?.engine).toBe('chatterbox_mtl');
  });
});

describe('song plan (pure)', () => {
  const installed = (engine: 'ace' | 'levo'): boolean => engine === 'ace' || engine === 'levo';
  it('an ACE song is covered (keeps its melody) in any of ACE-Step\'s 50 languages', () => {
    expect(songPlanFor({ engine: 'ace', hasAudio: true }, 'es', installed)).toMatchObject({ engine: 'ace', mode: 'cover', go_between: false });
    expect(songTargets({ engine: 'ace', hasAudio: true }, installed, 'en')).toHaveLength(ACE_STEP_LANGUAGES.length - 1);
    expect(songPlanFor({ engine: 'ace', hasAudio: true }, 'es', installed, { mode: 'fresh' })).toMatchObject({ engine: 'ace', mode: 'fresh' });
  });

  it('a LeVo song stays LeVo for its four languages; otherwise ACE-Step stands in and says so', () => {
    expect(songPlanFor({ engine: 'levo', hasAudio: true }, 'ja', installed)).toMatchObject({ engine: 'levo', mode: 'fresh', go_between: false });
    const fr = songPlanFor({ engine: 'levo', hasAudio: true }, 'fr', installed);
    expect(fr).toMatchObject({ engine: 'ace', mode: 'cover', go_between: true });
    expect(fr?.note).toMatch(/personal use only/);
    expect(songPlanFor({ engine: 'levo', hasAudio: true }, 'fr', installed, { engine: 'levo' })).toBeNull();
  });

  it('an uploaded song can only be covered; nothing without ACE-Step', () => {
    expect(songPlanFor({ engine: 'upload', hasAudio: true }, 'es', installed)).toMatchObject({ mode: 'cover', go_between: false });
    expect(songPlanFor({ engine: 'upload', hasAudio: true }, 'es', installed, { mode: 'fresh' })).toBeNull();
    expect(songPlanFor({ engine: 'upload', hasAudio: true }, 'es', (e) => e === 'levo')).toBeNull();
    expect(() => songPlanFor({ engine: 'ace', hasAudio: true }, 'es', installed, { engine: 'levo', mode: 'cover' })).toThrow(/Only ACE-Step makes covers/);
  });
});

describe('prompts and answers (pure)', () => {
  it('counts syllables roughly, CJK one per character', () => {
    expect(countSyllables('I walk alone beneath the moon')).toBe(8);
    expect(countSyllables('Camino solo bajo la luna')).toBe(10);
    expect(countSyllables('月の下')).toBe(3);
    expect(countSyllables('[Chorus]')).toBe(0);
    // Synalepha: Spanish sings a vowel across two words as one syllable; English does not merge.
    expect(countSyllables('Caminé por fuego, apretando los dientes', 'es')).toBe(countSyllables('Caminé por fuego, apretando los dientes') - 1);
    expect(countSyllables('de amor', 'es')).toBe(2);
    expect(countSyllables('the apple', 'en')).toBe(3);
  });

  it('asks for singable lines with syllable counts and tags kept', () => {
    const [system, user] = lyricsTranslateMessages('[Verse]\nI walk alone beneath the moon\n\n[Chorus]\nOh oh', 'es', 'en', 'indie pop');
    expect(system!.content).toMatch(/SUNG to the same melody/);
    expect(system!.content).toMatch(/within about 1-2 syllables/);
    expect(system!.content).toMatch(/back into English/);
    expect(user!.content).toContain('[Verse]\n1. (8 syllables) I walk alone beneath the moon\n[Chorus]\n2. (2 syllables) Oh oh');
    expect(user!.content).toContain('Style of the song: indie pop');
    expect(speechMessages('Hello there.', 'fr', 'en')[1]!.content).toMatch(/Source language: English\.\nTranslate into French:\n\nHello there\./);
  });

  it('aligns the answer to the source: tags restored, literal meaning and syllables per line', () => {
    const answer = '<think>x</think>```json\n{"lines": [{"tag": "[Verso]"}, {"n": 1, "sung": "Camino solo bajo la luna", "literal": "I walk alone under the moon"}, {"n": 2, "sung": "Oh oh", "literal": "Oh oh"}]}\n```';
    const parsed = parseLyricsTranslation(answer, '[Verse]\nI walk alone beneath the moon\n[Chorus]\nOh oh', 'es');
    expect(parsed.lyrics).toBe('[Verse]\nCamino solo bajo la luna\n\n[Chorus]\nOh oh');
    expect(parsed.lines[1]).toEqual({ sung: 'Camino solo bajo la luna', literal: 'I walk alone under the moon', syllables_source: 8, syllables: 10 });
    // No JSON: the answer is taken as the lyrics.
    expect(parseLyricsTranslation('[Verse]\nHola', '[Verse]\nHi').lyrics).toBe('[Verse]\nHola');
    expect(lyricLines('[Intro]\n\nla la')).toEqual([{ tag: '[Intro]' }, { text: 'la la', syllables: 2 }]);
  });

  it('cleans a spoken answer', () => {
    expect(cleanSpeech('Translation: "Bonjour à tous."')).toBe('Bonjour à tous.');
    expect(cleanSpeech('```\nHola.\n```')).toBe('Hola.');
  });
});

describe('timed segments (pure)', () => {
  const segs = [{ start: 0, end: 2.5, text: 'Hello there.', speaker: 'A' }, { start: 2.5, end: 6, text: 'Welcome to the course.' }];
  it('asks for one translation per line, each fitting its time', () => {
    const [system, user] = segmentMessages(segs, 'es', 'en');
    expect(system!.content).toMatch(/never merging or splitting lines/);
    expect(user!.content).toContain('1. (2.5 s) Hello there.\n2. (3.5 s) Welcome to the course.');
  });
  it('keeps timing and speaker; refuses an answer that does not line up', () => {
    expect(parseSegmentTranslation('{"segments": [{"n": 1, "text": "Hola."}, {"n": 2, "text": "Bienvenidos al curso."}]}', segs)).toEqual([
      { start: 0, end: 2.5, text: 'Hola.', speaker: 'A' }, { start: 2.5, end: 6, text: 'Bienvenidos al curso.' },
    ]);
    expect(parseSegmentTranslation('{"segments": [{"n": 1, "text": "Hola. Bienvenidos."}]}', segs)).toBeNull();
    expect(parseSegmentTranslation('Hola', segs)).toBeNull();
  });
  it('a bad engine is a 422 on the server', () => {
    try {
      speechEngineFor({ engine: 'chatterbox', voiceType: 'clone' }, 'fr', all, 'espeak');
      throw new Error('accepted');
    } catch (error) {
      expect(error).toMatchObject({ status: 422, param: 'engine' });
    }
  });
});

describe('translateSource, the reusable step (stub model)', () => {
  const service = (): TranslateService => {
    const api = { config: () => ({ music_lyrics_model: null }) } as unknown as Api;
    return new TranslateService(api);
  };
  it('segments: batched, timing kept, retried once when the answer does not line up', async () => {
    const chat = vi.spyOn(TranslateService.prototype as unknown as { chat: (...args: unknown[]) => Promise<{ text: string; model: string }> }, 'chat');
    chat.mockResolvedValueOnce({ text: 'not json', model: 'm' }).mockResolvedValueOnce({ text: '{"segments": [{"n": 1, "text": "Hola."}]}', model: 'm' });
    try {
      const out = await service().translateSource({ kind: 'key' } as never, { language: 'es', segments: [{ start: 1, end: 2, text: 'Hi.' }], kind: 'video' });
      expect(out).toEqual({ language: 'es', source_language: null, source_text: 'Hi.', text: 'Hola.', segments: [{ start: 1, end: 2, text: 'Hola.' }], model: 'm' });
      expect(chat).toHaveBeenCalledTimes(2);
      await expect(service().translateSource({ kind: 'key' } as never, { language: 'es', segments: [{ start: 3, end: 1, text: 'x' }] })).rejects.toMatchObject({ status: 422, param: 'segments' });
      await expect(service().translateSource({ kind: 'key' } as never, { language: 'xx-long', text: 'Hi' })).rejects.toMatchObject({ status: 422, param: 'language' });
      await expect(service().translateSource({ kind: 'key' } as never, { language: 'es' })).rejects.toMatchObject({ status: 422, param: 'text' });
    } finally {
      chat.mockRestore();
    }
  });
  it('text: spoken translation through the same step as the clips', async () => {
    const translate = vi.spyOn(TranslateService.prototype, 'translateText').mockResolvedValue({ text: 'Bonjour.', model: 'm' });
    try {
      const out = await service().translateSource({ kind: 'key' } as never, { language: 'fr', text: 'Hello.', from: 'en' });
      expect(out).toEqual({ language: 'fr', source_language: 'en', source_text: 'Hello.', text: 'Bonjour.', model: 'm' });
      expect(translate.mock.calls[0]?.slice(1, 6)).toEqual(['speech', 'Hello.', 'fr', 'en', '']);
    } finally {
      translate.mockRestore();
    }
  });
});

describe('the preparer (stub job system)', () => {
  const stub = (spec: Record<string, unknown>, meta: Record<string, unknown>) => {
    const record = { id: 'mus_t', kind: 'music', model: 'music-ace', keyId: 'k1', userId: null, cls: 'normal', params: { spec, public: {}, meta: { translate: meta } } } as unknown as JobRecord;
    const calls: string[] = [];
    const api = {
      jobs: { patchMeta: (r: JobRecord, p: Record<string, unknown>) => Object.assign(r.params.meta, p), progress: (_id: string, _f: number, m: string) => calls.push(m), note: (_id: string, m: string) => calls.push(m), cancelRequested: () => false },
      ctx: { keys: { get: () => ({ id: 'k1' }), cap: (k: unknown) => k }, users: { get: () => null } },
      config: () => ({ music_lyrics_model: null }),
    } as unknown as Api;
    return { service: new TranslateService(api), record, calls };
  };
  const meta = { from: 'mus_a', kind: 'song', language: 'es', source_language: 'en', source_text: '[Verse]\nHi', transcribe_path: null, text: null, engine: 'ace', go_between: false, note: null, style: 'pop' };

  it('translates, then hands the worker the lyrics and, where its spec has the field, the lyric language', async () => {
    const translate = vi.spyOn(TranslateService.prototype, 'translateText').mockResolvedValue({ text: '[Verse]\nHola', lines: [{ tag: '[Verse]' }, { sung: 'Hola', literal: 'Hello' }], model: 'm' });
    try {
      const ace = stub({ lyrics: '[Verse]\nHi', language: null, mode: 'cover' }, meta);
      expect(await ace.service.prepare(ace.record)).toEqual({ lyrics: '[Verse]\nHola', language: 'es' });
      expect(ace.record.params.public).toMatchObject({ lyrics: '[Verse]\nHola', language: 'es', translated_from: 'mus_a' });
      expect(ace.record.params.meta.translate).toMatchObject({ text: '[Verse]\nHola', model: 'm', lines: [{ tag: '[Verse]' }, { sung: 'Hola', literal: 'Hello' }] });
      expect(ace.calls).toEqual(['translating into Spanish', 'translated: waiting for the worker']);
      // LeVo has no lyric-language field: only the lyrics.
      const levo = stub({ lyrics: '[Verse]\nHi' }, meta);
      expect(await levo.service.prepare(levo.record)).toEqual({ lyrics: '[Verse]\nHola' });
      // A text given by the caller is used as it is.
      const given = stub({ input: 'Hi.' }, { ...meta, kind: 'speech', text: 'Hola.' });
      translate.mockClear();
      expect(await given.service.prepare(given.record)).toEqual({ input: 'Hola.' });
      expect(translate).not.toHaveBeenCalled();
      // Too long once translated.
      const long = stub({ input: 'Hi.' }, { ...meta, kind: 'speech', text: 'x'.repeat(4097) });
      await expect(long.service.prepare(long.record)).rejects.toThrow(/4097 characters, more than the 4096/);
    } finally {
      translate.mockRestore();
    }
  });
});

// ---- end to end ---------------------------------------------------------------------------------------------------

function wav(seconds: number, rate = 22050): Buffer {
  const pcm = Buffer.alloc(Math.floor(seconds * rate) * 2);
  for (let n = 0; n < pcm.length / 2; n += 1) pcm.writeInt16LE(Math.round(9000 * Math.sin((2 * Math.PI * (180 + 60 * Math.sin(n / 2000)) * n) / rate)), n * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'latin1'); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8, 'latin1'); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36, 'latin1'); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

describe('translate end to end (fake workers)', () => {
  let server: GenServer;
  let ann: string;
  let bob: string;
  let pics: string;
  let fakeTranslate: MockInstance<TranslateService['translateText']>;
  beforeAll(async () => {
    fakeTranslate = vi.spyOn(TranslateService.prototype, 'translateText');
    const song = fakeModel({ kind: 'music', eligible: [1, 2], vram_mb: 20000, files: [{ name: 'audio.wav', bytes: 9600 }], duration_s: 0.1, args: ['--valid-media'] });
    server = await startGenServer({
      models: machineModels({
        voice: fakeModel({ kind: 'voice', eligible: [1, 2], vram_mb: 8000, files: [{ name: 'speech.mp3', bytes: 3000 }], duration_s: 0.1, args: ['--valid-media'], extra: { idle_ttl_s: 3 } }),
        'music-ace': song,
        'music-levo': song,
      }),
    });
    ann = server.createKey({ name: 'ann', scopes: ['voice', 'sound'] }).key;
    bob = server.createKey({ name: 'bob', scopes: ['voice', 'sound'] }).key;
    pics = server.createKey({ name: 'pics', scopes: ['images'] }).key;
  }, 60_000);
  afterEach(() => {
    fakeTranslate.mockClear();
    fakeTranslate.mockImplementation(async () => { throw new Error('no translation set up'); });
  });
  afterAll(async () => {
    fakeTranslate.mockRestore();
    await server?.close();
  });

  it('speech in a cloned voice: a new clip in Spanish by Chatterbox Multilingual, the original untouched', async () => {
    const voice = await server.call('/v1/audio/voices', { key: ann, body: { name: 'Ann', consent: true, audio: `data:audio/wav;base64,${wav(8).toString('base64')}` } });
    expect(voice.status).toBe(201);
    const spoken = await server.call('/v1/audio/speech', { key: ann, body: { input: 'Good morning [pause 300ms] everyone.', voice: voice.json.id, seed: 7, exaggeration: 0.7 } });
    expect(spoken.status).toBe(200);
    const id = String(spoken.headers['x-moonpie-job']);
    const original = await waitJob(server, ann, id);

    const options = await server.call(`/v1/jobs/${id}/translate`, { key: ann });
    expect(options.status, options.text).toBe(200);
    expect(options.json).toMatchObject({ kind: 'speech', translatable: true, source_engine: 'chatterbox', source_language: 'en', source_text: 'Good morning everyone.' });
    expect(options.json.targets.find((t: { language: string }) => t.language === 'es')).toMatchObject({ engine: 'chatterbox_mtl', go_between: true });
    expect(options.json.targets.some((t: { language: string }) => t.language === 'en')).toBe(false);

    fakeTranslate.mockImplementation(async (_who, _kind, text, language) => ({ text: `(${language}) ${text}`, model: 'fake-llm' }));
    const made = await server.call(`/v1/jobs/${id}/translate`, { key: ann, body: { language: 'es' } });
    expect(made.status).toBe(202);
    const job = made.json.jobs[0];
    expect(job).toMatchObject({ kind: 'voice', parent_id: id, name: 'Good morning everyone. (Spanish)' });
    const done = await waitJob(server, ann, job.id);
    expect(done.state, JSON.stringify(done.error)).toBe("succeeded");
    expect(done.params).toMatchObject({ input: '(es) Good morning everyone.', engine: 'chatterbox_mtl', language: 'es', voice: voice.json.id, seed: 7, exaggeration: 0.7, translated_from: id });
    expect(fakeTranslate).toHaveBeenCalledWith(expect.anything(), 'speech', 'Good morning everyone.', 'es', 'en', '', false, expect.anything());
    const record = server.generators.jobs!.get(job.id)!;
    expect(record.params.meta.translate).toMatchObject({ from: id, language: 'es', text: '(es) Good morning everyone.', model: 'fake-llm' });
    // The original is as it was.
    expect((await waitJob(server, ann, id)).params).toEqual(original.params);

    // Edit first: the reviewed text is spoken as given, no language model.
    const edited = await server.call(`/v1/jobs/${id}/translate`, { key: ann, body: { language: 'fr', text: 'Bonjour à tous.', name: 'Bonjour' } });
    expect(edited.status).toBe(202);
    const fr = await waitJob(server, ann, edited.json.jobs[0].id);
    expect(fr).toMatchObject({ state: 'succeeded', name: 'Bonjour' });
    expect(fr.params).toMatchObject({ input: 'Bonjour à tous.', language: 'fr' });
    expect(fakeTranslate).toHaveBeenCalledTimes(1);
  }, 60_000);

  it('refuses what cannot be done, naming the field', async () => {
    const spoken = await server.call('/v1/audio/speech', { key: ann, body: { input: 'Hello.', voice: 'af_heart' } });
    const id = String(spoken.headers['x-moonpie-job']);
    await waitJob(server, ann, id);
    const bad = async (body: Record<string, unknown>, key = ann): Promise<{ status: number; message: string; param?: string }> => {
      const r = await server.call(`/v1/jobs/${id}/translate`, { key, body });
      return { status: r.status, message: r.json?.error?.message ?? '', param: r.json?.error?.param };
    };
    expect(await bad({ language: 'spanish' })).toMatchObject({ status: 422, param: 'language' });
    expect(await bad({ language: 'en' })).toMatchObject({ status: 422, message: expect.stringMatching(/already in English/) });
    // Kokoro and its stand-in (Chatterbox Multilingual) cannot speak Vietnamese.
    expect(await bad({ language: 'vi' })).toMatchObject({ status: 422, message: expect.stringMatching(/No engine on this server can speak Vietnamese/) });
    expect(await bad({ language: 'es', text: 'x'.repeat(4097) })).toMatchObject({ status: 422, param: 'text' });
    // Somebody else's clip, or a key without the scope, does not exist for them.
    expect((await bad({ language: 'es' }, bob)).status).toBe(404);
    expect((await bad({ language: 'es' }, pics)).status).toBe(403);
  }, 30_000);

  it('a song: lyrics adapted, covered by ACE-Step with the lyric language; an instrumental is refused', async () => {
    const r = await server.call('/v1/music', { key: ann, body: { prompt: 'indie pop', lyrics: '[Verse]\nI walk alone beneath the moon\n[Chorus]\nOh oh', seed: 41, bpm: 100, variations: 1, name: 'Moon', seconds: 30 } });
    const song = await waitJob(server, ann, r.json.jobs[0].id);
    expect(song.state).toBe('succeeded');
    const options = await server.call(`/v1/jobs/${song.id}/translate`, { key: ann });
    expect(options.json).toMatchObject({ kind: 'song', translatable: true, modes: ['cover', 'fresh'] });
    expect(options.json.targets.find((t: { language: string }) => t.language === 'es')).toMatchObject({ engine: 'ace', mode: 'cover' });

    fakeTranslate.mockImplementation(async () => ({ text: '[Verse]\nCamino solo bajo la luna\n\n[Chorus]\nOh oh', lines: [{ tag: '[Verse]' }, { sung: 'Camino solo bajo la luna', literal: 'I walk alone under the moon' }], model: 'fake-llm' }));
    const made = await server.call(`/v1/jobs/${song.id}/translate`, { key: ann, body: { language: 'es' } });
    expect(made.status).toBe(202);
    const job = made.json.jobs[0];
    expect(job).toMatchObject({ kind: 'music', parent_id: song.id, name: 'Moon (Spanish)' });
    const done = await waitJob(server, ann, job.id);
    expect(done.state, JSON.stringify(done.error)).toBe("succeeded");
    expect(done.params).toMatchObject({ edit: 'cover', source_job_id: song.id, seed: 41, lyrics: '[Verse]\nCamino solo bajo la luna\n\n[Chorus]\nOh oh', language: 'es', prompt: 'indie pop' });
    const record = server.generators.jobs!.get(job.id)!;
    expect(record.params.meta.translate).toMatchObject({ lines: [{ tag: '[Verse]' }, { sung: 'Camino solo bajo la luna', literal: 'I walk alone under the moon' }] });
    expect(fakeTranslate.mock.calls[0]?.slice(1, 6)).toEqual(['song', '[Verse]\nI walk alone beneath the moon\n[Chorus]\nOh oh', 'es', null, 'indie pop']);

    // Fresh: the same engine, settings and seed, no source audio.
    const fresh = await server.call(`/v1/jobs/${song.id}/translate`, { key: ann, body: { language: 'fr', mode: 'fresh', text: '[Verse]\nJe marche seul' } });
    expect(fresh.status).toBe(202);
    const fr = await waitJob(server, ann, fresh.json.jobs[0].id);
    expect(fr.params).toMatchObject({ engine: 'ace', seed: 41, bpm: 100, lyrics: '[Verse]\nJe marche seul', language: 'fr' });
    expect(fr.params.edit).toBeUndefined();

    const inst = await server.call('/v1/music', { key: ann, body: { prompt: 'lofi beat', instrumental: true, variations: 1, seconds: 20 } });
    const beat = await waitJob(server, ann, inst.json.jobs[0].id);
    expect((await server.call(`/v1/jobs/${beat.id}/translate`, { key: ann })).json).toMatchObject({ translatable: false, reason: expect.stringMatching(/instrumental/) });
    const refused = await server.call(`/v1/jobs/${beat.id}/translate`, { key: ann, body: { language: 'es' } });
    expect([refused.status, refused.json.error.message]).toEqual([422, expect.stringMatching(/instrumental: it has no words to translate/)]);
  }, 60_000);

  it('POST /v1/translate/text: the translation step alone, for keys with voice, sound or avatar (and llm for sent text)', async () => {
    fakeTranslate.mockImplementation(async (_who, _kind, text, language) => ({ text: `(${language}) ${text}`, model: 'fake-llm' }));
    const writer = server.createKey({ name: 'writer', scopes: ['voice', 'llm'] }).key;
    const r = await server.call('/v1/translate/text', { key: writer, body: { language: 'de', text: 'Good night.', from: 'en' } });
    expect([r.status, r.json]).toEqual([200, { language: 'de', source_language: 'en', source_text: 'Good night.', text: '(de) Good night.', model: 'fake-llm' }]);
    expect((await server.call('/v1/translate/text', { key: writer, body: { language: 'de', kind: 'poem', text: 'x' } })).status).toBe(422);
    expect((await server.call('/v1/translate/text', { key: pics, body: { language: 'de', text: 'x' } })).status).toBe(403);
    // SEC-35: text the caller sends runs the language model, so a studio key without llm is refused.
    const denied = await server.call('/v1/translate/text', { key: ann, body: { language: 'de', text: 'Good night.' } });
    expect([denied.status, denied.json.error.message]).toEqual([403, expect.stringContaining('llm scope')]);
  });

  it('lists every model\'s languages and what is installed', async () => {
    const r = await server.call('/v1/translate/languages', { key: ann });
    expect(r.status).toBe(200);
    const byId = Object.fromEntries(r.json.models.map((m: { id: string }) => [m.id, m]));
    expect(byId.levo).toMatchObject({ kind: 'song', languages: ['zh', 'en', 'es', 'ja'], installed: true });
    expect(byId.ace.languages).toHaveLength(50);
    expect(byId.cosyvoice).toMatchObject({ installed: false });
    expect(byId.chatterbox_mtl.language_names.sw).toBe('Swahili');
    const engines: VoiceEngine[] = ['kokoro', 'chatterbox', 'chatterbox_mtl', 'cosyvoice', 'indextts'];
    expect(engines.every((e) => byId[e])).toBe(true);
  });
});
