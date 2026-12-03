import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkInterpret, InterpretError, interpretDirection, interpretOptions, interpretSpeech, interpretStages, kokoroVoiceFor } from '@moonpie/shared';
import { speechMessages } from '../../src/generators/translate.js';
import { startFakeLlama, type FakeLlama } from '../fake-llama.mjs';
import { waitFor } from '../helpers.js';
import { machineModels, png, startGenServer, type GenServer } from './helpers.js';

interface Frame {
  kind: string;
  json?: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  segment?: number;
  bytes?: number;
}

function decode(body: Buffer): Frame[] {
  const frames: Frame[] = [];
  let offset = 0;
  while (offset + 5 <= body.length) {
    const kind = String.fromCharCode(body[offset] as number);
    const length = body.readUInt32BE(offset + 1);
    const payload = body.subarray(offset + 5, offset + 5 + length);
    offset += 5 + length;
    if (kind === 'J') frames.push({ kind, json: JSON.parse(payload.toString('utf8')) });
    else frames.push({ kind, segment: payload.readUInt32BE(0), bytes: payload.length - (kind === 'A' ? 4 : 8) });
  }
  expect(offset).toBe(body.length);
  return frames;
}
const label = (frame: Frame): string => (frame.kind === 'J' ? `J:${frame.json!.type}` : `${frame.kind}${frame.segment}`);

function tone(seconds: number, rate: number): Buffer {
  const out = Buffer.alloc(Math.floor(seconds * rate) * 2);
  for (let n = 0; n < out.length / 2; n += 1) out.writeInt16LE(Math.round(9000 * Math.sin((2 * Math.PI * (180 + 60 * Math.sin(n / 2000)) * n) / rate)), n * 2);
  return out;
}
function wav(pcm: Buffer, rate: number): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8, 'latin1');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}
function multipart(fields: Record<string, string>, file: { name: string; bytes: Buffer }): { body: Buffer; headers: Record<string, string> } {
  const boundary = '----interpreter-test';
  const parts = Object.entries(fields).map(([name, value]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  parts.push(Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\n\r\n`), file.bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]));
  return { body: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
/** What the microphone sent, for the stand-in voice worker: the words (and the language) it will "hear". */
function spoken(text: string, language?: string): string {
  const head = Buffer.from(`FAKE-STT:${JSON.stringify({ text, ...(language ? { language } : {}) })}\0`);
  return Buffer.concat([head, Buffer.alloc(head.length % 2), tone(2, 16000)]).toString('base64');
}

describe('interpreter: the plan, the direction and the voice (pure)', () => {
  it('checks the request: two different known languages, a voice kind, a speaker', () => {
    expect(checkInterpret(undefined)).toBeNull();
    expect(checkInterpret({ from: 'EN', to: ' es ' })).toEqual({ from: 'en', to: 'es', voice: 'builtin', speaker: 'me', sentences: true, speak_back: true });
    expect(checkInterpret({ from: 'en', to: 'de', voice: 'mine', speaker: 'auto', sentences: false, speak_back: false })).toEqual({ from: 'en', to: 'de', voice: 'mine', speaker: 'auto', sentences: false, speak_back: false });
    const refused = (raw: unknown): string => {
      try {
        checkInterpret(raw);
      } catch (error) {
        expect(error).toBeInstanceOf(InterpretError);
        return (error as InterpretError).param;
      }
      throw new Error('accepted');
    };
    expect(refused('en-es')).toBe('interpret');
    expect(refused({ from: 'en', to: 'en' })).toBe('interpret.to');
    expect(refused({ from: 'xx', to: 'es' })).toBe('interpret.from');
    expect(refused({ from: 'en', to: 'tlh' })).toBe('interpret.to');
    expect(refused({ from: 'en', to: 'es', voice: 'robot' })).toBe('interpret.voice');
    expect(refused({ from: 'en', to: 'es', speaker: 'nobody' })).toBe('interpret.speaker');
    expect(refused({ from: 'en', to: 'es', sentences: 'yes' })).toBe('interpret.sentences');
  });

  it('auto follows the detected language: theirs means them, anything else means me', () => {
    const plan = { from: 'en', to: 'es', speaker: 'auto' as const };
    expect(interpretDirection(plan, 'es')).toBe('them');
    expect(interpretDirection(plan, 'ES')).toBe('them');
    expect(interpretDirection(plan, 'en')).toBe('me');
    expect(interpretDirection(plan, 'fr')).toBe('me');
    expect(interpretDirection(plan, null)).toBe('me');
    expect(interpretDirection({ ...plan, speaker: 'them' }, 'en')).toBe('them');
    expect(interpretDirection({ ...plan, speaker: 'me' }, 'es')).toBe('me');
  });

  it('picks the engine that speaks the language: Kokoro where it has a voice, Chatterbox Multilingual for the rest and for clones', () => {
    expect(kokoroVoiceFor('es', 'af_heart')).toBe('ef_dora');
    expect(kokoroVoiceFor('es', 'am_michael')).toBe('em_alex');
    expect(kokoroVoiceFor('en', 'am_michael')).toBe('am_michael');
    expect(kokoroVoiceFor('de', 'af_heart')).toBeNull();
    expect(interpretSpeech('es', 'builtin', false, 'am_michael')).toMatchObject({ engine: 'kokoro', voice: 'em_alex', cloned: false });
    expect(interpretSpeech('de', 'builtin', false)).toMatchObject({ engine: 'chatterbox_mtl', language_id: 'de', cloned: false });
    expect(interpretSpeech('es', 'mine', true)).toMatchObject({ engine: 'chatterbox_mtl', language_id: 'es', cloned: true });
    expect(interpretSpeech('en', 'mine', true)).toMatchObject({ engine: 'chatterbox', cloned: true });
    expect(interpretSpeech('es', 'mine', false)).toBeNull();
    const options = interpretOptions();
    expect(options.languages.find((l) => l.code === 'es')).toEqual({ code: 'es', name: 'Spanish', builtin: true, clone: true, fast: true });
    expect(options.languages.find((l) => l.code === 'de')).toMatchObject({ clone: true, fast: false });
    expect(options.languages.map((l) => l.name)).toEqual([...options.languages.map((l) => l.name)].sort());
  });

  it('splits a turn\'s timings into the stages the page shows', () => {
    expect(interpretStages({ heard: 0.6, asked: 0.62, thought: 1.5, voiced: 4.5, seen: 4.66, done: 6 })).toEqual({ listen: 0.6, translate: 0.9, speak: 3, lips: 0.16, total: 4.66 });
    expect(interpretStages({ asked: 0.01, thought: 0.4, voiced: 0.6, done: 1 })).toEqual({ listen: null, translate: 0.4, speak: 0.2, lips: null, total: 0.6 });
    expect(interpretStages(null)).toEqual({ listen: null, translate: null, speak: null, lips: null, total: null });
  });
});

describe('interpreter: a live avatar turn that translates instead of answering', () => {
  let server: GenServer;
  let llama: FakeLlama;
  let key: string;
  const specs: { op: string; spec: Record<string, unknown> }[] = [];
  const settings = { look: 'maya', voice: 'am_michael' };
  beforeAll(async () => {
    llama = await startFakeLlama({ slots: 2, delayMs: 60 });
    server = await startGenServer({ models: { avatar: machineModels().avatar }, llm: { llm: [{ id: 'brain', type: 'external', url: llama.url, slots: 2, upstream_model: 'fake-model' }] } });
    key = server.createKey({ name: 'interpreter', scopes: ['avatar', 'llm'] }).key;
    const looks = join(server.app.ctx.paths.outputs, 'avatar', 'looks');
    mkdirSync(join(looks, 'maya'), { recursive: true });
    writeFileSync(join(looks, 'maya', 'look.json'), JSON.stringify({ id: 'maya', name: 'Maya', builtin: true }));
    writeFileSync(join(looks, 'maya', 'portrait.png'), png(256, 256));
    // What each step asked of the workers (the step jobs are removed as soon as a turn has read them).
    const jobs = server.generators.jobs!;
    const seen = new Set<string>();
    jobs.on('event', (id) => {
      const record = jobs.get(id);
      if (!record || seen.has(id) || !['tts', 'stt', 'speak'].includes(String(record.params.meta.logical_op))) return;
      seen.add(id);
      specs.push({ op: String(record.params.meta.logical_op), spec: record.params.spec });
    });
    await api('/power', { body: { on: true } });
    await waitFor(async () => (await api('/state')).json.power.state === 'on', 15000, 'the avatar to switch on');
    await api('/looks/maya/prepare', { body: { expressions: false } });
    await waitFor(async () => (await api('/state')).json.preparing.look === null, 15000, 'the look to be prepared');
  }, 40000);
  afterAll(async () => {
    await server.close();
    await llama.close();
  });
  const api = (path: string, options: Parameters<GenServer['call']>[1] = {}): ReturnType<GenServer['call']> => server.call(`/v1/avatars${path}`, { key, ...options });
  const turn = async (body: Record<string, unknown>): Promise<Frame[]> => {
    specs.length = 0;
    const response = await api('/turn', { body: { session: 'interp-1', settings, ...body } });
    expect(response.status, response.text).toBe(200);
    return decode(response.raw);
  };
  const lastRequest = (): { messages: { role: string; content: string }[]; [key: string]: unknown } => llama.state.requests.at(-1)!.body as never;

  it('lists what it can do', async () => {
    const options = await api('/interpret');
    expect(options.status).toBe(200);
    expect(options.json.languages.some((l: { code: string }) => l.code === 'es')).toBe(true);
    expect(options.json.estimate).toMatchObject({ speak_mine: 3, lips: 0.16 });
    expect((await server.call('/v1/avatars/interpret')).status).toBe(401);
  });

  it('you speak, it is heard in your language, translated with Translate\'s prompt and spoken sentence by sentence by a voice of the other language, lips moving', async () => {
    llama.state.scripted.push(['¿Podemos mover la reunión al jueves', ' por la tarde? ', 'Tengo que', ' recoger a', ' los niños', ' antes.']);
    const frames = await turn({ audio: spoken('Can we move the meeting to Thursday afternoon? I have to pick up the kids first.'), interpret: { from: 'en', to: 'es' } });
    const events = frames.filter((f) => f.kind === 'J').map((f) => f.json!);
    expect(events[0]).toEqual({ type: 'user', text: 'Can we move the meeting to Thursday afternoon? I have to pick up the kids first.', speaker: 'me', language: 'en', into: 'es', voice: 'built-in voice · Kokoro em_alex' });
    expect(events.filter((e) => e.type === 'text').map((e) => e.delta).join('')).toBe('¿Podemos mover la reunión al jueves por la tarde? Tengo que recoger a los niños antes.');
    const segs = events.filter((e) => e.type === 'seg');
    expect(segs.map((s) => s.text)).toEqual(['¿Podemos mover la reunión al jueves por la tarde?', 'Tengo que recoger a los niños antes.']);
    // Your face says it: every sentence has its sound and its talking pictures.
    for (const seg of segs) {
      expect(seg.frames).toBeGreaterThan(0);
      expect(frames.filter((f) => f.kind === 'V' && f.segment === seg.id)).toHaveLength(seg.frames);
      expect(frames.some((f) => f.kind === 'A' && f.segment === seg.id)).toBe(true);
    }
    // The first sentence is on its way while the model still writes the second.
    const labels = frames.map(label);
    expect(labels.indexOf('J:seg')).toBeLessThan(labels.lastIndexOf('J:text'));
    expect(Object.keys(frames.at(-1)!.json!.timings)).toEqual(['heard', 'asked', 'thought', 'voiced', 'seen', 'done']);
    // Heard in English, spoken by a Spanish Kokoro voice of the avatar's gender (no blend, no second voice).
    expect(specs.find((s) => s.op === 'stt')!.spec).toMatchObject({ language: 'en', format: 'pcm_s16le_16k' });
    const tts = specs.filter((s) => s.op === 'tts').map((s) => s.spec);
    expect(tts).toHaveLength(2);
    expect(tts[0]).toMatchObject({ engine: 'kokoro', voice: 'em_alex', sample: '', stream_pcm: true });
    expect(tts[0]).not.toHaveProperty('voice2');
    expect(tts[0]).not.toHaveProperty('language_id');
    // The model was asked to translate (Translate's spoken-length prompt), not to answer; nothing is remembered.
    const sent = lastRequest();
    const [system, user] = speechMessages('Can we move the meeting to Thursday afternoon? I have to pick up the kids first.', 'es', 'en');
    expect(sent).toMatchObject({ stream: true, temperature: 0.3, chat_template_kwargs: { enable_thinking: false } });
    expect(sent.messages).toHaveLength(2);
    expect(sent.messages[0]!.content.startsWith(system!.content)).toBe(true);
    expect(sent.messages[0]!.content).toContain('never answer it');
    expect(sent.messages[1]).toEqual(user);
    llama.state.scripted.push('Hasta luego.');
    await turn({ text: 'See you later.', interpret: { from: 'en', to: 'es' } });
    expect(lastRequest().messages).toHaveLength(2);
  });

  it('conversation mode: the other person answers in their language; you read it and hear it in yours, without your face saying it', async () => {
    llama.state.scripted.push('Yes, three works for me.');
    const frames = await turn({ audio: spoken('Sí, a las tres me va bien.', 'es'), interpret: { from: 'en', to: 'es', speaker: 'auto' } });
    const events = frames.filter((f) => f.kind === 'J').map((f) => f.json!);
    expect(events[0]).toMatchObject({ type: 'user', text: 'Sí, a las tres me va bien.', speaker: 'them', language: 'es', into: 'en', voice: 'built-in voice · Kokoro am_michael' });
    // Detected, not told: the listening model got no language.
    expect(specs.find((s) => s.op === 'stt')!.spec).toMatchObject({ language: '' });
    const seg = events.find((e) => e.type === 'seg')!;
    expect(seg).toMatchObject({ text: 'Yes, three works for me.', frames: 0, speaker: 'them' });
    expect(frames.map(label)).toEqual(['J:user', 'J:text', 'J:seg', 'A0', 'J:done']);
    expect(specs.some((s) => s.op === 'speak')).toBe(false);
    expect(lastRequest().messages[1]!.content).toContain('Source language: Spanish.');
    expect(lastRequest().messages[1]!.content).toContain('Translate into English');
    // Detected as yours: it goes the other way, with the face.
    llama.state.scripted.push('Perfecto.');
    const mine = await turn({ audio: spoken('Perfect.', 'en'), interpret: { from: 'en', to: 'es', speaker: 'auto' } });
    expect(mine[0]!.json).toMatchObject({ speaker: 'me', into: 'es' });
    expect(mine.some((f) => f.kind === 'V')).toBe(true);
    // Captions only: the other person's words are not said aloud.
    llama.state.scripted.push('Good night.');
    const quiet = await turn({ audio: spoken('Buenas noches.'), interpret: { from: 'en', to: 'es', speaker: 'them', speak_back: false } });
    expect(quiet.map(label)).toEqual(['J:user', 'J:text', 'J:done']);
    expect(quiet[0]!.json).toMatchObject({ speaker: 'them', voice: null });
    expect(specs.find((s) => s.op === 'stt')!.spec).toMatchObject({ language: 'es' });
    expect(specs.some((s) => s.op === 'tts')).toBe(false);
  });

  it('your own voice: the cloned sample speaks the other language (Chatterbox Multilingual); the whole translation at once when asked', async () => {
    const refused = await api('/turn', { body: { session: 'interp-1', settings, text: 'Hello.', interpret: { from: 'en', to: 'es', voice: 'mine' } } });
    expect(refused.status).toBe(422);
    expect(refused.json.error.message).toMatch(/needs a voice sample/);
    const made = await api('/voices', multipart({ name: 'Me' }, { name: 'me.wav', bytes: wav(tone(5, 44100), 44100) }));
    expect(made.status, made.text).toBe(200);
    llama.state.scripted.push(['Hola a todos. ', 'Gracias por venir.']);
    const frames = await turn({ settings: { ...settings, sample: made.json.id }, text: 'Hello everyone. Thanks for coming.', interpret: { from: 'en', to: 'es', voice: 'mine', sentences: false } });
    expect(frames[0]!.json).toMatchObject({ speaker: 'me', voice: 'your cloned voice · Chatterbox Multilingual' });
    // One piece: nothing is spoken until the translation is complete.
    expect(frames.filter((f) => f.json?.type === 'seg').map((f) => f.json!.text)).toEqual(['Hola a todos. Gracias por venir.']);
    const tts = specs.filter((s) => s.op === 'tts').map((s) => s.spec);
    expect(tts).toHaveLength(1);
    expect(tts[0]).toMatchObject({ engine: 'chatterbox_mtl', language_id: 'es', sample: { path: expect.stringContaining(`${made.json.id}.wav`) } });
    expect(Object.keys(frames.at(-1)!.json!.timings)).toEqual(['asked', 'thought', 'voiced', 'seen', 'done']);
  });

  it('refuses what cannot work before the stream starts, and says when nothing was heard', async () => {
    const bad = async (body: Record<string, unknown>): Promise<number> => (await api('/turn', { body: { session: 'interp-1', settings, ...body } })).status;
    expect(await bad({ text: 'hi', interpret: { from: 'en', to: 'en' } })).toBe(422);
    expect(await bad({ text: 'hi', interpret: { from: 'en', to: 'xx' } })).toBe(422);
    expect(await bad({ say: 'hi', interpret: { from: 'en', to: 'es' } })).toBe(422);
    expect(await bad({ text: 'hi', interpret: 'en-es' })).toBe(422);
    const before = llama.state.requests.length;
    expect((await turn({ audio: spoken(''), interpret: { from: 'en', to: 'es' } })).map(label)).toEqual(['J:nothing', 'J:done']);
    expect(llama.state.requests.length).toBe(before);
    // A model failure ends the turn with its words, as in a conversation.
    const broken = await turn({ text: 'FAIL500 please', interpret: { from: 'en', to: 'es' } });
    expect(broken.at(-1)!.json!.type).toBe('error');
  });
});
