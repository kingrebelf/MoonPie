/**
 * The avatar in the mock server: every `/v1/avatars/*` route of `apps/server/src/generators/avatar.ts`, with the
 * same shapes and sentences, and a turn that streams the real binary frames (`J` / `A` / `V`) with drawn faces and
 * a hummed voice, so the page plays a whole conversation without a server.
 *
 * `avatar-schema.json` is the server's own schema, defaults and presets, written from its build:
 *   node -e "import('./apps/server/dist/generators/avatar-settings.js').then(m=>require('fs').writeFileSync(
 *     'apps/web/src/api/mock/avatar-schema.json', JSON.stringify({groups:m.SCHEMA,defaults:m.DEFAULTS,presets:m.PRESETS})))"
 *
 * Flags: `?mockAvatar=0` the avatar model is not installed, `?mockAvatar=busy` no GPU becomes free,
 * `?mockAvatar=empty` no look exists yet, `?mockAvatar=slow` pictures are made at half speed.
 */
import { InterpretError, checkInterpret, interpretDirection, interpretOptions, interpretSpeech } from '@moonpie/shared';
import { mockTranslate, mockHeard } from './interpret-phrases';
import type { AvatarPower, AvatarPreset, AvatarState, AvatarVoices } from '../types';
import { encodeAudio, encodeJson, encodeVideo } from '../../pages/avatar/lib/tlv';
import type { TurnMessage } from '../../pages/avatar/lib/tlv';
import fixture from './avatar-schema.json';
import { binary, err, json, N, S } from './router';
import type { Ctx, Router } from './router';

const VARIANTS = ['neutral', 'happy', 'serious', 'surprised', 'sad'] as const;
type Variant = (typeof VARIANTS)[number];

interface Look {
  id: string;
  name: string;
  builtin: boolean;
  prepared: boolean;
  chin: number | null;
  still: boolean;
  variants: string[];
  frames: number | null;
  width: number | null;
  height: number | null;
  /** Drawing parameters: skin, hair and shirt hues. */
  hue: [skin: number, hair: number, shirt: number];
}

function flag(): string {
  try {
    return new URLSearchParams(globalThis.location?.search ?? '').get('mockAvatar') ?? '';
  } catch {
    return '';
  }
}
const now = (): number => Date.now() / 1000;
const unprocessable = (message: string): Response => err(422, 'invalid_request', message);

// ---- pictures and sound ---------------------------------------------------------------------------------------

/** The smallest JPEG there is (1 x 1, grey): what a picture is where there is no canvas (tests in node). */
const TINY_JPEG = Uint8Array.from(atob('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/yQALCAABAAEBAREA/8wABgAQEAX/2gAIAQEAAD8A0s8g/9k='), (c) => c.charCodeAt(0));

function canvas(w: number, h: number): OffscreenCanvas | null {
  return typeof OffscreenCanvas === 'undefined' ? null : new OffscreenCanvas(w, h);
}

/** A friendly drawn face: `mouth` 0..1 is how far it is open, `t` moves the head and blinks. */
function drawFace(g: OffscreenCanvasRenderingContext2D, w: number, h: number, look: Look, variant: Variant, mouth: number, t: number): void {
  const [skin, hair, shirt] = look.hue;
  const sky = g.createLinearGradient(0, 0, 0, h);
  sky.addColorStop(0, `hsl(${shirt} 16% 30%)`);
  sky.addColorStop(1, `hsl(${shirt} 20% 14%)`);
  g.fillStyle = sky;
  g.fillRect(0, 0, w, h);
  const cx = w / 2 + Math.sin(t * 0.9) * w * 0.012;
  const cy = h * 0.46 + Math.sin(t * 1.3) * h * 0.006;
  const r = w * 0.23;
  // shoulders
  g.fillStyle = `hsl(${shirt} 45% 42%)`;
  g.beginPath();
  g.ellipse(cx, h * 1.02, w * 0.42, h * 0.26, 0, Math.PI, 0);
  g.fill();
  // neck
  g.fillStyle = `hsl(${skin} 48% 58%)`;
  g.fillRect(cx - r * 0.3, cy + r * 0.7, r * 0.6, r * 0.75);
  // hair behind, head, hair on top
  g.fillStyle = `hsl(${hair} 40% 20%)`;
  g.beginPath();
  g.ellipse(cx, cy - r * 0.08, r * 1.08, r * 1.24, 0, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = `hsl(${skin} 52% 66%)`;
  g.beginPath();
  g.ellipse(cx, cy, r * 0.9, r * 1.1, 0, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = `hsl(${hair} 40% 20%)`;
  g.beginPath();
  g.ellipse(cx, cy - r * 0.78, r * 0.92, r * 0.5, 0, Math.PI, 0);
  g.fill();
  // eyes (a blink every few seconds) and brows by expression
  const blink = t % 3.7 < 0.12 ? 0.15 : 1;
  const wide = variant === 'surprised' ? 1.35 : variant === 'happy' ? 0.8 : 1;
  const brow = variant === 'serious' ? 0.1 : variant === 'sad' ? -0.1 : variant === 'surprised' ? -0.02 : 0;
  for (const side of [-1, 1]) {
    const ex = cx + side * r * 0.36;
    const ey = cy - r * 0.12;
    g.fillStyle = 'hsl(0 0% 98%)';
    g.beginPath();
    g.ellipse(ex, ey, r * 0.15, r * 0.1 * blink * wide, 0, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = `hsl(${hair} 35% 16%)`;
    g.beginPath();
    g.ellipse(ex, ey, r * 0.065, r * 0.075 * blink * wide, 0, 0, Math.PI * 2);
    g.fill();
    g.strokeStyle = `hsl(${hair} 40% 18%)`;
    g.lineWidth = r * 0.055;
    g.lineCap = 'round';
    g.beginPath();
    g.moveTo(ex - side * r * 0.17, ey - r * (0.27 + (variant === 'surprised' ? 0.08 : 0)) + side * side * brow * r * -1);
    g.lineTo(ex + side * r * 0.17, ey - r * (0.27 + (variant === 'surprised' ? 0.08 : 0)) + brow * r);
    g.stroke();
  }
  // mouth
  const my = cy + r * 0.52;
  const curve = variant === 'happy' ? 0.16 : variant === 'sad' ? -0.12 : variant === 'serious' ? -0.02 : 0.06;
  const open = Math.max(0, Math.min(1, mouth));
  g.fillStyle = 'hsl(350 45% 28%)';
  g.strokeStyle = 'hsl(350 50% 38%)';
  g.lineWidth = r * 0.05;
  g.beginPath();
  g.moveTo(cx - r * 0.32, my);
  g.quadraticCurveTo(cx, my + r * (curve + open * 0.42), cx + r * 0.32, my);
  g.quadraticCurveTo(cx, my + r * (curve - open * 0.1), cx - r * 0.32, my);
  g.fill();
  g.stroke();
}

async function facePicture(look: Look, variant: Variant, mouth: number, t: number, size = 384, quality = 0.72): Promise<Uint8Array> {
  const c = canvas(size, size);
  const g = c?.getContext('2d');
  if (!c || !g) return TINY_JPEG;
  drawFace(g, size, size, look, variant, mouth, t);
  return new Uint8Array(await (await c.convertToBlob({ type: 'image/jpeg', quality })).arrayBuffer());
}

/** A hummed "voice": a pitch that wanders, with a syllable every 180 ms. Returns the samples and the loudness per picture. */
function hum(seconds: number, pitch: number, seed: number): { pcm: Int16Array; envelope: number[] } {
  const sr = 24000;
  const n = Math.round(seconds * sr);
  const pcm = new Int16Array(n);
  const frames = Math.max(1, Math.round(seconds * 25));
  const envelope = new Array<number>(frames).fill(0);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const syllable = Math.max(0, Math.sin(Math.PI * ((t * 5.5 + seed * 0.37) % 1))) ** 0.7;
    const edge = Math.min(1, t * 30, (seconds - t) * 30);
    const f = pitch * (1 + 0.08 * Math.sin(t * 2.1 + seed) + 0.03 * Math.sin(t * 9.3));
    phase += (2 * Math.PI * f) / sr;
    const voice = Math.sin(phase) * 0.55 + Math.sin(phase * 2) * 0.25 + Math.sin(phase * 3) * 0.12;
    const amp = syllable * edge;
    pcm[i] = Math.round(voice * amp * 0.22 * 32767);
    const frame = Math.min(frames - 1, Math.floor(t * 25));
    envelope[frame] = Math.max(envelope[frame] as number, amp);
  }
  return { pcm, envelope };
}

// ---- what it says ---------------------------------------------------------------------------------------------

const REPLIES: [RegExp, Variant, string][] = [
  [/\b(hello|hi|hey)\b/i, 'happy', 'Hello! It is good to see you. What would you like to talk about today?'],
  [/\b(sad|tired|bad day|awful)\b/i, 'sad', 'I am sorry to hear that. Do you want to tell me what happened? I am listening.'],
  [/\b(wow|guess what|surprise)\b/i, 'surprised', 'Oh! I did not expect that. Tell me everything, from the start.'],
  [/\b(interview|job|work)\b/i, 'serious', 'Let us begin. Tell me about a project you are proud of, and what your part in it was.'],
  [/\?$/, 'neutral', 'That is a good question. The short answer is yes, with one condition. Shall I explain the condition?'],
];
function reply(text: string, name: string): { variant: Variant; text: string } {
  for (const [pattern, variant, answer] of REPLIES) if (pattern.test(text.trim())) return { variant, text: answer };
  return { variant: 'neutral', text: `I hear you. You said: ${text.trim().slice(0, 120) || 'nothing much'}. I am ${name}, and this is the mock server speaking, so my answers are short.` };
}
const sentences = (text: string): string[] => text.match(/[^.!?]+[.!?]+|\S[^.!?]*$/g)?.map((s) => s.trim()).filter(Boolean) ?? [];

// ---- routes ---------------------------------------------------------------------------------------------------

export function registerAvatar(router: Router): void {
  const mode = flag();
  const installed = mode !== '0';
  const hues: Record<string, Look['hue']> = { maya: [24, 18, 262], daniel: [28, 30, 205], rosa: [18, 350, 330], kai: [32, 45, 150], nova: [22, 280, 20] };
  const looks: Look[] = mode === 'empty' || !installed ? [] : Object.entries(hues).map(([id, hue]) => ({
    id, name: id[0]?.toUpperCase() + id.slice(1), builtin: true, prepared: true, chin: 10, still: true, variants: [...VARIANTS], frames: 150, width: 640, height: 640, hue,
  }));
  const userPresets: AvatarPreset[] = [];
  const samples: { id: string; name: string }[] = [];
  const spoken = new Map<string, number>();
  let power: { state: 'off' | 'starting' | 'on' | 'error'; message: string; gpu: number | null; since: number; lastTurn: number } = { state: 'off', message: '', gpu: null, since: now(), lastTurn: 0 };
  let preparing: AvatarState['preparing'] = { look: null, variant: null, error: null, error_look: null };
  let seq = 0;

  const view = (): AvatarPower => {
    if (power.state === 'starting') {
      const waited = now() - power.since;
      if (mode === 'busy' || waited < 1.2) power.message = waited < 0.5 ? 'Asking for a GPU' : 'Waiting for a free GPU';
      else if (waited < 3.2) power.message = 'Loading the voice and face models on GPU 3';
      else power = { state: 'on', message: 'Running on GPU 3', gpu: 3, since: now(), lastTurn: now() };
    }
    const ready = power.state === 'on' ? { state: 'ready', gpus: [3] } : undefined;
    return {
      state: power.state,
      message: power.message,
      gpu: power.gpu,
      since: power.since,
      idle_off_in: power.state === 'on' ? Math.max(0, Math.trunc(900 - (now() - power.lastTurn))) : null,
      // The real server answers `{}` while off; the shared type names both keys, so the mock keeps them (null).
      workers: { face: ready ?? null, voice: ready ?? null },
    };
  };
  const findLook = (id: string | undefined): Look | undefined => looks.find((l) => l.id === id);
  const off = (): Response => json({ error: { code: 'conflict', message: 'The avatar is off. Turn it on first.' } }, 409);

  router.get('/v1/avatars/schema', () => json({ groups: fixture.groups, defaults: fixture.defaults }));
  router.get('/v1/avatars/interpret', () => json(interpretOptions()));
  /** Interpreter: how many sentences each side has spoken into the mock microphone (it "hears" the next demo line). */
  let heardCount = 0;
  router.get('/v1/avatars/state', () => {
    const out: AvatarState = {
      power: view(),
      looks: looks.map(({ hue: _hue, ...row }) => row),
      preparing,
      llm: { name: 'qwen3.8-27b', label: 'qwen3.8-27b', healthy: true, loaded: true },
      rate: mode === 'slow' ? 12.5 : 25,
    };
    return json(out);
  });
  router.post('/v1/avatars/power', ({ body }) => {
    if (typeof body['on'] !== 'boolean') return unprocessable('on must be true or false');
    if (body['on']) {
      if (!installed) return err(503, 'model_unavailable', 'The avatar is not installed on this server');
      if (power.state !== 'on' && power.state !== 'starting') power = { state: 'starting', message: 'Asking for a GPU', gpu: null, since: now(), lastTurn: 0 };
    } else if (power.state !== 'off') power = { state: 'off', message: 'Turned off', gpu: null, since: now(), lastTurn: 0 };
    return json(view());
  });

  router.get('/v1/avatars/presets', () => json({ presets: [...(fixture.presets as AvatarPreset[]), ...userPresets] }));
  router.post('/v1/avatars/presets', ({ body }) => {
    const name = S(body['name']).trim();
    if (!name || name.length > 60) return unprocessable('name must be 1 to 60 characters');
    const row: AvatarPreset = { id: `user-${(++seq).toString(16).padStart(8, '0')}`, name, builtin: false, settings: { ...(body['settings'] as Record<string, unknown>) } };
    const at = userPresets.findIndex((p) => p.name === name);
    if (at >= 0) userPresets[at] = { ...row, id: (userPresets[at] as AvatarPreset).id };
    else userPresets.push(row);
    return json(at >= 0 ? userPresets[at] : row);
  });
  router.delete('/v1/avatars/presets/:preset', ({ params }) => {
    const at = userPresets.findIndex((p) => p.id === params['preset']);
    if (at >= 0) userPresets.splice(at, 1);
    return json({ ok: true });
  });

  router.get('/v1/avatars/looks/:look/poster', async ({ params }) => {
    const look = findLook(params['look']);
    if (!look) return err(404, 'not_found', 'Unknown look');
    return binary(await facePicture(look, 'neutral', 0, 1, 512, 0.85), 'image/jpeg', { 'Cache-Control': 'private, max-age=60' });
  });
  // The idle loop is an MP4 the mock cannot make; the page falls back to the still picture.
  router.get('/v1/avatars/looks/:look/idle', ({ params }) => (findLook(params['look']) ? err(409, 'conflict', 'This look is not prepared yet') : err(404, 'not_found', 'Unknown look')));
  router.post('/v1/avatars/looks', () => {
    const id = `my-look-${(++seq).toString(16).padStart(6, '0')}`;
    looks.push({ id, name: 'My look', builtin: false, prepared: false, chin: null, still: true, variants: [], frames: null, width: null, height: null, hue: [26, (seq * 67) % 360, (seq * 131) % 360] });
    return json({ id });
  });
  router.delete('/v1/avatars/looks/:look', ({ params }) => {
    const look = findLook(params['look']);
    if (!look) return err(404, 'not_found', 'Unknown look');
    if (look.builtin) return err(403, 'forbidden', 'Built-in looks cannot be deleted');
    looks.splice(looks.indexOf(look), 1);
    return json({ ok: true });
  });
  router.post('/v1/avatars/looks/:look/prepare', ({ params, body }) => {
    const look = findLook(params['look']);
    if (!look) return err(404, 'not_found', 'Unknown look');
    if (power.state !== 'on') return off();
    if (preparing.look) return json({ status: 'busy' });
    const chin = N(body['chin'], 10);
    const all = body['expressions'] !== false && look.still;
    preparing = { look: look.id, variant: 'neutral', error: null, error_look: null };
    setTimeout(() => {
      Object.assign(look, { prepared: true, chin, variants: ['neutral'], frames: 150, width: 640, height: 640 });
      if (!all) {
        preparing = { ...preparing, look: null, variant: null };
        return;
      }
      preparing = { ...preparing, variant: 'happy' };
      setTimeout(() => {
        look.variants = [...VARIANTS];
        preparing = { ...preparing, look: null, variant: null };
      }, 2500);
    }, 2500);
    return json({ status: 'started' });
  });

  router.get('/v1/avatars/voices', () => {
    const out: AvatarVoices = {
      kokoro: [
        { id: 'af_heart', name: 'Heart', language: 'English (US)', gender: 'female' },
        { id: 'af_bella', name: 'Bella', language: 'English (US)', gender: 'female' },
        { id: 'am_michael', name: 'Michael', language: 'English (US)', gender: 'male' },
        { id: 'bf_emma', name: 'Emma', language: 'English (UK)', gender: 'female' },
        { id: 'bm_george', name: 'George', language: 'English (UK)', gender: 'male' },
        { id: 'ef_dora', name: 'Dora', language: 'Spanish', gender: 'female' },
        { id: 'ff_siwis', name: 'Siwis', language: 'French', gender: 'female' },
      ],
      samples,
    };
    return json(out);
  });
  const addSample = (name: string): Response => {
    const row = { id: `v${(++seq).toString(16).padStart(8, '0')}`, name: name.trim().slice(0, 40) || 'My voice' };
    samples.push(row);
    return json(row);
  };
  // The upload itself is multipart, which the mock transport does not read: every recording "works".
  router.post('/v1/avatars/voices', () => addSample('My voice'));
  router.post('/v1/avatars/voices/from-call', ({ body }) => {
    if ((spoken.get(S(body['session'])) ?? 0) < 6) return unprocessable('Not enough of your voice yet: say a few more sentences to the avatar (about 10 seconds in all), then try again');
    return addSample(S(body['name'], 'My voice'));
  });
  router.delete('/v1/avatars/voices/:voice', ({ params }) => {
    const at = samples.findIndex((s) => s.id === params['voice']);
    if (at < 0) return err(404, 'not_found', 'Unknown voice');
    samples.splice(at, 1);
    return json({ ok: true });
  });

  let lastGlance = '';
  router.post('/v1/avatars/observe', ({ body }) => {
    const settings = (body['settings'] ?? {}) as Record<string, unknown>;
    if (settings['see_user'] !== true || power.state !== 'on') return json({ ok: false });
    lastGlance = 'a person facing the camera, in a room with soft light';
    return json({ ok: true });
  });
  router.post('/v1/avatars/reset', () => json({ ok: true }));

  router.post('/v1/avatars/turn', (ctx) => turn(ctx));

  function turn(ctx: Ctx): Response {
    const body = ctx.body;
    const session = S(body['session']);
    if (!/^[A-Za-z0-9_-]{4,64}$/.test(session)) return unprocessable('session must be 4 to 64 letters, digits, - or _');
    let interp: ReturnType<typeof checkInterpret>;
    try {
      interp = checkInterpret(body['interpret']);
    } catch (e) {
      if (e instanceof InterpretError) return unprocessable(e.message);
      throw e;
    }
    if (power.state !== 'on') return off();
    const settings = { ...(fixture.defaults as Record<string, unknown>), ...((body['settings'] ?? {}) as Record<string, unknown>) };
    if (interp?.voice === 'mine' && !samples.some((row) => row.id === S(settings['sample']))) return unprocessable('Your own voice needs a voice sample: record or pick one under Voice, or use a built-in voice');
    const look = findLook(S(settings['look']));
    if (!look?.prepared) return err(409, 'conflict', 'This look is not prepared yet');
    power.lastTurn = now();
    const say = S(body['say']);
    const audio = S(body['audio']);
    const typed = S(body['text']);
    const greet = body['greet'] === true;
    const name = S(settings['name'], 'Avatar');
    const slow = mode === 'slow';
    const started = performance.now();
    const elapsed = (): number => Math.round((performance.now() - started) / 10) / 100;
    let closed = false;
    const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const out = (bytes: Uint8Array): void => {
          if (!closed) controller.enqueue(bytes);
        };
        const msg = (m: TurnMessage): void => out(encodeJson(m));
        ctx.signal?.addEventListener('abort', () => {
          closed = true;
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        }, { once: true });
        const timings: Record<string, number> = {};
        try {
          let heard = typed;
          if (audio) {
            // 16 kHz, 16-bit: 32 000 bytes a second, 4/3 of that in base64.
            const seconds = (audio.length * 0.75) / 32000;
            await wait(180);
            timings['heard'] = elapsed();
            if (seconds < 0.3) {
              msg({ type: 'nothing' });
              msg({ type: 'done', timings });
              return;
            }
            spoken.set(session, (spoken.get(session) ?? 0) + seconds);
            heard = 'Hello, can you hear me?';
          }
          let variant: Variant = 'neutral';
          let text = say;
          // Interpreter: translate what was said instead of answering it (the mock "hears" a demo conversation).
          let them = false;
          if (interp && !say) {
            let detected: string | null = null;
            if (audio) {
              const line = mockHeard(interp, heardCount++);
              heard = line.text;
              detected = line.language;
            }
            them = interpretDirection(interp, detected) === 'them';
            const source = them ? interp.to : interp.from;
            const target = them ? interp.from : interp.to;
            const speech = them && !interp.speak_back ? null : interpretSpeech(target, them ? 'builtin' : interp.voice, true, S(settings['voice'], 'af_heart'));
            msg({ type: 'user', text: heard, speaker: them ? 'them' : 'me', language: source, into: target, voice: speech ? speech.label : null });
            text = mockTranslate(heard, source, target);
            await wait(520);
            timings['asked'] = elapsed();
            for (let i = 0; i < text.length && !closed; i += 6) {
              msg({ type: 'text', delta: text.slice(i, i + 6) });
              if (i === 0) timings['thought'] = elapsed();
              await wait(14);
            }
            if (!speech) {
              timings['done'] = elapsed();
              msg({ type: 'done', timings });
              return;
            }
            // A cloned voice takes about three seconds a sentence; a built-in one a fraction of that.
            await wait(speech.cloned ? 2400 : 80);
          } else if (!say) {
            if (heard) {
              msg({ type: 'user', text: heard });
              if (audio && settings['hear_tone'] === true && settings['show_seen'] === true) msg({ type: 'noticed', sense: 'heard', text: 'speaking calmly, at an even pace' });
            }
            if (lastGlance && settings['see_user'] === true && settings['show_seen'] === true) {
              timings['looked'] = elapsed();
              msg({ type: 'noticed', sense: 'saw', text: lastGlance });
              lastGlance = '';
            }
            const answer = greet ? { variant: 'happy' as Variant, text: `Hi, I am ${name}. It is lovely to meet you. What is on your mind?` } : reply(heard, name);
            variant = settings['expressions'] === true ? answer.variant : 'neutral';
            text = answer.text;
            await wait(260);
            timings['asked'] = elapsed();
            // The reply arrives a few characters at a time, as from the language model.
            for (let i = 0; i < text.length && !closed; i += 6) {
              msg({ type: 'text', delta: text.slice(i, i + 6) });
              if (i === 0) timings['thought'] = elapsed();
              await wait(14);
            }
          }
          let cursor = N(body['cursor']);
          const pitch = /^(am|bm)_/.test(S(settings['voice'])) ? 120 : 205;
          let id = 0;
          for (const sentence of sentences(text)) {
            if (closed) return;
            const seconds = Math.max(0.6, sentence.length * 0.055);
            const { pcm, envelope } = hum(seconds, pitch, id + sentence.length);
            const frames = envelope.length;
            await wait(120);
            if (id === 0) timings['voiced'] = elapsed();
            msg({ type: 'seg', id, text: sentence, frames: them ? 0 : frames, start: cursor % 150, cycle: 150, sr: 24000, rate: slow ? 12.5 : 25, variant });
            out(encodeAudio(id, pcm));
            // The other person's words in your language are sound and captions only.
            for (let i = 0; i < (them ? 0 : frames) && !closed; i++) {
              out(encodeVideo(id, i, await facePicture(look, variant, (envelope[i] as number) * 0.9, (cursor + i) / 25)));
              if (id === 0 && i === 0) timings['seen'] = elapsed();
              await wait(slow ? 80 : 24);
            }
            cursor += frames;
            id += 1;
          }
          timings['done'] = elapsed();
          msg({ type: 'done', timings });
        } catch (e) {
          msg({ type: 'error', message: e instanceof Error ? e.message : 'The mock avatar failed' });
        } finally {
          if (!closed) {
            closed = true;
            controller.close();
          }
        }
      },
      cancel() {
        closed = true;
      },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' } });
  }
}
