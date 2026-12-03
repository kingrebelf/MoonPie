/**
 * Cast (`/v1/cast*`) and Showrunner (`/v1/films*`) in the mock. Mirrors `apps/server/src/cast/` and
 * `apps/server/src/showrunner/`: the same shapes and the same refusals, with time standing in for the workers (a
 * picture takes a second or two of `world.now`, a clip eight, assembling three). Pictures are small drawings made
 * from the words (`cast-art.ts`); a "clip" is its scene with a slow push in.
 */
import {
  CAST_LIMITS, CAST_SLOTS, EMOTION_PRESETS, FILM_ASPECTS, FILM_FRAME, FILM_LENGTHS, FILM_LIMITS, FILM_MIX_DEFAULT, FILM_MODES, FILM_PICTURE, FILM_RESOLUTIONS, blankShot,
  castPicturePrompt, cleanTraits, clipsNeeded, filmEta, filmSubtitles, filmTimeline, narrationEstimate, plainCastDraft, plainStoryboard, shotLength,
} from '@moonpie/shared';
import type {
  CastCharacter, CastDraft, CastSlot, CastVoice, Film, FilmAspect, FilmLength, FilmMix, FilmMode, FilmNarrator, FilmPart, FilmResolution, FilmShot, FilmShotView, FilmStatus,
  FilmSummary, FilmTake,
} from '@moonpie/shared';
import { characterSvg, sceneClipSvg, sceneSvg } from './cast-art';
import { synthWav } from './media';
import { binary, err, json, text } from './router';
import type { Ctx, Router } from './router';
import type { World } from './world';

interface MockCharacter {
  id: string;
  name: string;
  description: string;
  bio: string;
  traits: string[];
  look: string;
  style: string;
  line: string;
  voice: CastVoice | null;
  /** Slot -> when its picture is (or was) ready, in world seconds; and how many times it was drawn (a new look). */
  pictures: Partial<Record<CastSlot, { at: number; rev: number }>>;
  real_person: boolean;
  consent: { given: boolean; at: number; by: string | null } | null;
  shared: boolean;
  owner: 'you' | 'shared';
  created: number;
  updated: number;
}

interface MockTake { n: number; start: number; end: number; clips: number }
interface MockShot extends FilmShot {
  keyAt: number | null;
  keyRev: number;
  keySig: string;
  voiceAt: number | null;
  voiceSeconds: number | null;
  sfxAt: number | null;
  takes: MockTake[];
}
interface MockFilm {
  id: string;
  title: string;
  premise: string;
  length: FilmLength;
  style: string;
  score: string;
  mode: FilmMode;
  aspect: FilmAspect;
  resolution: FilmResolution;
  narrator: FilmNarrator;
  cast: string[];
  status: FilmStatus;
  message: string | null;
  notes: string[];
  source: 'model' | 'plain' | null;
  shots: MockShot[];
  musicAt: number | null;
  mix: FilmMix;
  startAt: number | null;
  writeAt: number | null;
  assembleAt: number | null;
  cut: { n: number; seconds: number; at: number; sig: string } | null;
  pictures: boolean;
  created: number;
  updated: number;
}

const bad = (message: string, param?: string): Response => err(422, 'invalid_request', message, undefined, param);
const str = (value: unknown, max: number): string => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const VOICE_NAMES: Record<string, string> = { bm_george: 'George', af_heart: 'Heart', am_puck: 'Puck', af_bella: 'Bella', am_onyx: 'Onyx', bf_emma: 'Emma' };
/** The storyboard the mock's "language model" writes for the demo premise; any other premise gets the plain one. */
const LIGHTHOUSE: Omit<FilmShot, 'id' | 'cast' | 'seconds' | 'hold' | 'offset' | 'take'>[] = [
  { narration: 'Every night at dusk, the lighthouse lamp was lit.', picture: 'a lighthouse on a rock at dusk above a calm sea', motion: 'slow push in', sound: 'waves on rocks' },
  { narration: 'So did Pip, the small tin robot who kept it burning.', picture: 'a small tin robot polishing a lighthouse lamp at night', motion: 'gentle drift upward', sound: '' },
  { narration: 'The sea was never the same twice.', picture: 'a wide night sea under a big moon, a lighthouse far away', motion: 'slow pan to the right', sound: 'sea wind' },
  { narration: 'One evening, a knock came at the door.', picture: 'a lighthouse door at dusk, fog on the sea', motion: 'slow push in on the door', sound: 'three knocks on a wooden door' },
  { narration: 'Nobody knocks on a lighthouse.', picture: 'a small tin robot looking at a wooden door inside a room', motion: 'the camera holds still', sound: '' },
  { narration: 'Pip opened the door.', picture: 'an open door, a tin robot, fog and night sea outside', motion: 'slow pull back', sound: 'a door creaks' },
  { narration: 'Outside: a very small boat, lost in the fog.', picture: 'a very small boat in thick fog at night below a lighthouse', motion: 'slow pan to the left', sound: '' },
  { narration: 'It had lost its way home.', picture: 'a small boat on a dark sea in fog, moon behind clouds', motion: 'gentle drift', sound: '' },
  { narration: 'Pip knew about light.', picture: 'a tin robot beside the great lamp of a lighthouse at night', motion: 'slow push in', sound: '' },
  { narration: 'They turned the lamp toward the harbour.', picture: 'a lighthouse beam sweeping over a night sea toward a harbour town', motion: 'pan with the beam', sound: 'a heavy lamp turning' },
  { narration: 'And the moon followed the little boat home.', picture: 'a small boat sailing under the moon toward a harbour town at night', motion: 'slow pull back', sound: '' },
  { narration: 'The town slept through all of it.', picture: 'a sleeping harbour town at night, a lighthouse on the far shore', motion: 'gentle drift upward', sound: '' },
];

export function registerCastAndFilms(router: Router, world: World): void {
  const now = (): number => world.now / 1000;
  let seq = 0;
  const newId = (prefix: string, length = 12): string => {
    seq += 1;
    return `${prefix}${`mock${seq.toString(36)}`.padEnd(length, '0').slice(0, length)}`;
  };
  const characters = new Map<string, MockCharacter>();
  const films = new Map<string, MockFilm>();

  // ---- cast -----------------------------------------------------------------------------------------------------

  const allSlots = (at: number): MockCharacter['pictures'] => Object.fromEntries(CAST_SLOTS.map((slot) => [slot, { at, rev: 1 }]));
  const seedCharacter = (input: Partial<MockCharacter> & { name: string; look: string }): MockCharacter => {
    const at = now() - 86400;
    const character: MockCharacter = {
      id: newId('cast_'), description: '', bio: '', traits: [], style: 'gouache storybook illustration', line: '', voice: null, pictures: allSlots(at), real_person: false, consent: null, shared: false,
      owner: 'you', created: at, updated: at, ...input,
    };
    characters.set(character.id, character);
    return character;
  };
  const biscuit = seedCharacter({
    name: 'Captain Biscuit', description: 'A grumpy tin robot who runs a bakery on the moon.', bio: 'A grumpy tin robot who runs a bakery on the moon. Complains about everything, secretly gives away the best pies.',
    traits: ['dry humour', 'short sentences', 'calls everyone "crumb"'], look: 'a dented tin robot with round brass eyes, a flour-dusted apron and a tall baker\'s hat', line: 'Crumbs. Every one of you.',
    voice: { voice: 'bm_george', preset: 'serious', speed: 0.95 },
  });
  const pip = seedCharacter({
    name: 'Pip', description: 'A small tin robot who keeps a lighthouse.', bio: 'A small tin robot who keeps a lighthouse. Quiet, careful, and fond of the sea.', traits: ['quiet', 'careful'],
    look: 'a small tin robot with one antenna and a red scarf', line: 'I know about light.', voice: { voice: 'am_puck', preset: 'warm' },
  });
  seedCharacter({
    name: 'Aunt Mabel', description: 'An old woman who knits storms.', bio: 'An old woman who knits storms into scarves and gives them to sailors.', traits: ['patient', 'sly'], look: 'an old woman with silver hair in a bun and a long green cardigan',
    style: 'watercolour', line: 'A storm is only wool that has not been wound yet.', voice: { voice: 'bf_emma', preset: 'calm' }, shared: true, owner: 'shared',
  });

  const pictureUrl = (c: MockCharacter, slot: CastSlot): string | null => {
    const picture = c.pictures[slot];
    return picture && picture.at <= now() ? `/v1/cast/${c.id}/pictures/${slot}?v=${picture.rev}` : null;
  };
  const viewCharacter = (c: MockCharacter): CastCharacter => ({
    id: c.id, object: 'cast.character', name: c.name, description: c.description, bio: c.bio, traits: c.traits, look: c.look, style: c.style, line: c.line,
    voice: c.voice ? { ...c.voice, name: VOICE_NAMES[c.voice.voice] ?? c.voice.voice, type: /^[vb][0-9a-f]{8}$/.test(c.voice.voice) ? (c.voice.voice.startsWith('v') ? 'clone' : 'blend') : 'builtin', usable: true, reason: null } : null,
    pictures: CAST_SLOTS.map((slot) => {
      const picture = c.pictures[slot];
      const drawing = !!picture && picture.at > now();
      // While a new look is drawn the one before it stays up (as on the server).
      const url = drawing ? (picture.rev > 1 ? `/v1/cast/${c.id}/pictures/${slot}?v=${picture.rev - 1}` : null) : pictureUrl(c, slot);
      return { slot, job_id: null, state: drawing ? 'drawing' : 'ready', url, error: null };
    }),
    real_person: c.real_person, consent: c.consent, shared: c.shared, owner: c.owner, created_at: c.created, updated_at: c.updated,
  });
  const character = (ctx: Ctx): MockCharacter | Response => characters.get(ctx.params['id'] ?? '') ?? err(404, 'not_found', 'Unknown character');
  const mine = (ctx: Ctx): MockCharacter | Response => {
    const found = character(ctx);
    if (found instanceof Response) return found;
    return found.owner === 'shared' ? err(403, 'forbidden', 'This character is shared with you: duplicate it to change it') : found;
  };

  /** Apply the request's fields; a Response is the refusal. */
  const applyCharacter = (c: MockCharacter, body: Record<string, unknown>, creating: boolean): Response | null => {
    if (creating || body['name'] !== undefined) {
      const name = str(body['name'], CAST_LIMITS.name + 1);
      if (!name) return bad('Give the character a name', 'name');
      if (name.length > CAST_LIMITS.name) return bad(`name must be at most ${CAST_LIMITS.name} characters`, 'name');
      c.name = name;
    }
    for (const field of ['description', 'bio', 'look', 'style', 'line'] as const) if (body[field] !== undefined) c[field] = str(body[field], CAST_LIMITS[field]);
    if (body['traits'] !== undefined) c.traits = cleanTraits(body['traits']);
    if (body['voice'] !== undefined) {
      const raw = body['voice'] as Record<string, unknown> | null;
      if (raw === null) c.voice = null;
      else if (typeof raw !== 'object' || typeof raw['voice'] !== 'string' || !raw['voice']) return bad('voice must be an object with a voice id (see GET /v1/audio/voices)', 'voice');
      else {
        if (typeof raw['preset'] === 'string' && raw['preset'] && !EMOTION_PRESETS.some((p) => p.id === raw['preset'])) return bad(`voice.preset must be one of ${EMOTION_PRESETS.map((p) => p.id).join(', ')}`, 'voice');
        c.voice = { voice: raw['voice'], ...(typeof raw['preset'] === 'string' && raw['preset'] ? { preset: raw['preset'] } : {}), ...(typeof raw['speed'] === 'number' ? { speed: raw['speed'] } : {}), ...(typeof raw['engine'] === 'string' && raw['engine'] ? { engine: raw['engine'] } : {}) };
      }
    }
    if (typeof body['real_person'] === 'boolean') c.real_person = body['real_person'];
    if (typeof body['shared'] === 'boolean') c.shared = body['shared'];
    const needsConsent = c.real_person || (c.voice ? /^v[0-9a-f]{8}$/.test(c.voice.voice) : false);
    if (body['consent'] === true) c.consent = { given: true, at: now(), by: 'user:mock' };
    else if (body['consent'] === false) c.consent = null;
    if (needsConsent && c.consent?.given !== true) return bad('This character is a real person or speaks with a cloned voice: confirm that you have the right to use the likeness (consent: true)', 'consent');
    c.updated = now();
    return null;
  };
  /** Start drawing slots: the portrait takes 1.5 s, each view another second after its reference is there. */
  const draw = (c: MockCharacter, slots: CastSlot[], thenViews: boolean): void => {
    const portraitAt = slots.includes('portrait') ? now() + 1.5 : (c.pictures.portrait?.at ?? now());
    const list = thenViews ? [...new Set<CastSlot>([...slots, ...CAST_SLOTS.filter((slot) => !c.pictures[slot])])] : slots;
    list.forEach((slot, index) => {
      const at = slot === 'portrait' ? portraitAt : Math.max(now(), portraitAt) + 1 + index * 0.6;
      c.pictures[slot] = { at, rev: (c.pictures[slot]?.rev ?? 0) + 1 };
    });
  };

  router.get('/v1/cast', () => json({ object: 'list', data: [...characters.values()].sort((a, b) => b.updated - a.updated).map(viewCharacter), limit: 100 }));
  router.post('/v1/cast/draft', async ({ body }) => {
    const description = str(body['description'], CAST_LIMITS.description);
    if (description.length < 3) return bad('Describe the character in a sentence', 'description');
    await new Promise((resolve) => setTimeout(resolve, 600));
    const plain = plainCastDraft(description, str(body['style'], CAST_LIMITS.style));
    const robot = /robot|tin/i.test(description);
    const draft: CastDraft = {
      ...plain, source: 'model', note: null,
      bio: `${description.replace(/[.\s]+$/, '')}. ${robot ? 'Speaks in short sentences and notices everything.' : 'Warm with friends, sharp with strangers.'}`,
      traits: robot ? ['dry humour', 'short sentences', 'secretly kind'] : ['curious', 'stubborn', 'quick to laugh'],
      look: robot ? `${description.replace(/^[^,]*,\s*/, '').replace(/[.\s]+$/, '')}, dented metal, round brass eyes` : description,
      style: plain.style || 'gouache storybook illustration',
      line: robot ? 'Crumbs. Every one of you.' : 'Well. That was not on the map.',
      voice: plain.voice ? { ...plain.voice, preset: robot ? 'serious' : 'warm' } : null,
    };
    return json(draft);
  });
  router.post('/v1/cast', ({ body }) => {
    const c: MockCharacter = { id: newId('cast_'), name: '', description: '', bio: '', traits: [], look: '', style: '', line: '', voice: null, pictures: {}, real_person: false, consent: null, shared: false, owner: 'you', created: now(), updated: now() };
    const refused = applyCharacter(c, body, true);
    if (refused) return refused;
    if (body['draw'] !== undefined && body['draw'] !== null && body['draw'] !== false && body['draw'] !== 'sheet' && body['draw'] !== 'portrait') return bad('draw must be "sheet", "portrait" or false', 'draw');
    if ([...characters.values()].filter((other) => other.owner === 'you').length >= 100) return err(409, 'conflict', 'You have 100 characters, the most one account may keep: delete one first');
    if (body['draw']) draw(c, ['portrait'], body['draw'] === 'sheet');
    characters.set(c.id, c);
    return json(viewCharacter(c), 201);
  });
  router.get('/v1/cast/:id', (ctx) => {
    const c = character(ctx);
    return c instanceof Response ? c : json(viewCharacter(c));
  });
  router.patch('/v1/cast/:id', (ctx) => {
    const c = mine(ctx);
    if (c instanceof Response) return c;
    const copy = structuredClone(c);
    const refused = applyCharacter(copy, ctx.body, false);
    if (refused) return refused;
    characters.set(c.id, copy);
    return json(viewCharacter(copy));
  });
  router.delete('/v1/cast/:id', (ctx) => {
    const c = mine(ctx);
    if (c instanceof Response) return c;
    characters.delete(c.id);
    return json({ id: c.id, deleted: true });
  });
  router.post('/v1/cast/:id/duplicate', (ctx) => {
    const c = character(ctx);
    if (c instanceof Response) return c;
    const copy: MockCharacter = { ...structuredClone(c), id: newId('cast_'), name: `${c.name} copy`.slice(0, CAST_LIMITS.name), shared: false, owner: 'you', pictures: c.owner === 'shared' ? {} : structuredClone(c.pictures), created: now(), updated: now() };
    characters.set(copy.id, copy);
    return json(viewCharacter(copy), 201);
  });
  router.post('/v1/cast/:id/pictures', (ctx) => {
    const c = mine(ctx);
    if (c instanceof Response) return c;
    if (!c.look && !c.description) return bad('Describe how the character looks first (look)', 'look');
    const asked = ctx.body['slots'];
    let slots: CastSlot[];
    if (asked === undefined || asked === null) {
      slots = CAST_SLOTS.filter((slot) => !c.pictures[slot]);
      if (!slots.length) slots = ['portrait'];
    } else if (!Array.isArray(asked) || asked.some((slot) => !(CAST_SLOTS as readonly unknown[]).includes(slot))) return bad(`slots must be a list of: ${CAST_SLOTS.join(', ')}`, 'slots');
    else slots = [...new Set(asked as CastSlot[])];
    if (!slots.includes('portrait') && !c.pictures.portrait) return err(409, 'conflict', 'Draw the portrait first: the other views are drawn from it');
    draw(c, slots, false);
    c.updated = now();
    return json({ character: viewCharacter(c), jobs: [] }, 202);
  });
  router.get('/v1/cast/:id/pictures/:slot', (ctx) => {
    const c = character(ctx);
    if (c instanceof Response) return c;
    const slot = ctx.params['slot'] as CastSlot;
    const picture = c.pictures[slot];
    if (!(CAST_SLOTS as readonly string[]).includes(slot) || !picture) return err(404, 'not_found', 'This picture has not been drawn');
    // `v` names the look: an older look (shown while a new one is drawn) is another drawing.
    const rev = Number(ctx.query.get('v')) || picture.rev;
    return text(characterSvg(`${castPicturePrompt(c, 'portrait')}${rev > 1 ? ` look ${rev}` : ''} ${c.name}`, slot), 'image/svg+xml');
  });
  router.post('/v1/cast/:id/audition', async (ctx) => {
    const c = character(ctx);
    if (c instanceof Response) return c;
    if (!c.voice) return err(409, 'conflict', 'This character has no voice yet');
    // An ordinary speech job of the mock, so the page can poll it and fetch its audio like any other.
    const speak = router.match('POST', '/v1/audio/speech');
    if (!speak) return err(503, 'model_unavailable', 'voice is not available on this server');
    const input = str(ctx.body['text'], CAST_LIMITS.line) || c.line || `Hello. My name is ${c.name}.`;
    const spoken = await speak.handler({ ...ctx, method: 'POST', path: '/v1/audio/speech', params: speak.params, query: new URLSearchParams(), body: { input, voice: c.voice.voice, ...(c.voice.preset ? { preset: c.voice.preset } : {}), ...(c.voice.speed ? { speed: c.voice.speed } : {}) } });
    const jobId = spoken.headers.get('X-MoonPie-Job');
    const read = jobId ? router.match('GET', `/v1/jobs/${jobId}`) : null;
    if (!spoken.ok || !jobId || !read) return err(502, 'upstream_error', 'The audition could not be spoken');
    const job = await read.handler({ ...ctx, method: 'GET', path: `/v1/jobs/${jobId}`, params: read.params, query: new URLSearchParams(), body: {} });
    return json(await job.json(), 202);
  });

  // ---- films ----------------------------------------------------------------------------------------------------

  const CLIP_S = 8;
  const lengthsOf = (film: MockFilm): { lengths: number[]; spoken: (number | null)[] } => {
    const spoken = film.shots.map((shot) => (shot.narration.trim() && shot.voiceAt !== null && shot.voiceAt <= now() ? shot.voiceSeconds : null));
    return { lengths: film.shots.map((shot, index) => shotLength(shot, spoken[index] ?? null)), spoken };
  };
  const keySig = (film: MockFilm, shot: FilmShot): string => `${shot.picture}|${film.style}|${film.aspect}|${shot.cast.join(',')}`;
  const cutSig = (film: MockFilm): string => JSON.stringify([film.mix, film.mode, film.aspect, film.resolution, film.shots.map((shot) => [shot.id, shot.narration, shot.hold, shot.offset, shot.take, shot.keyRev, shot.takes.filter((take) => take.end <= now()).length])]);
  const blank = (shot: FilmShot): MockShot => ({ ...shot, keyAt: null, keyRev: 0, keySig: '', voiceAt: null, voiceSeconds: null, sfxAt: null, takes: [] });
  const drawKeys = (film: MockFilm, only?: MockShot): void => {
    let n = 0;
    for (const shot of film.shots) {
      if (only ? shot !== only : shot.keyAt !== null) continue;
      if (!shot.picture.trim()) continue;
      shot.keyAt = now() + 1.2 + n * 0.5;
      shot.keyRev += 1;
      shot.keySig = keySig(film, shot);
      n += 1;
    }
  };
  /** Start filming at `at`: lines first, then two clips at a time (the mock's one pair of GPUs), the score beside them. */
  const startFilming = (film: MockFilm, at: number): void => {
    film.status = 'filming';
    film.startAt = null;
    film.assembleAt = null;
    drawKeys(film);
    film.shots.forEach((shot, index) => {
      if (shot.narration.trim() && shot.voiceAt === null) {
        shot.voiceAt = at + 0.6 + index * 0.3;
        shot.voiceSeconds = Math.max(1.2, narrationEstimate(shot.narration));
      }
      if (!shot.narration.trim()) Object.assign(shot, { voiceAt: null, voiceSeconds: null });
      if (shot.sound.trim() && shot.sfxAt === null) shot.sfxAt = at + 2 + index * 0.4;
    });
    if (film.score.trim() && film.musicAt === null) film.musicAt = at + 6;
    if (film.mode === 'film') {
      let lane = 0;
      const { lengths } = lengthsOf(film);
      film.shots.forEach((shot, index) => {
        if (shot.takes.length) return;
        const clips = clipsNeeded(lengths[index] as number, 2);
        const start = Math.max(at + 2, shot.keyAt ?? at) + Math.floor(lane / 2) * CLIP_S;
        shot.takes.push({ n: 1, start, end: start + CLIP_S * clips, clips });
        lane += clips;
      });
    }
  };
  /** Move a film on to where `world.now` has brought it. */
  const settle = (film: MockFilm): void => {
    const t = now();
    if (film.status === 'writing' && film.writeAt !== null && t >= film.writeAt) {
      const demo = /lighthouse/i.test(film.premise);
      const count = Math.round(film.length / 5);
      const drafted: FilmShot[] = demo
        ? LIGHTHOUSE.slice(0, Math.min(count, LIGHTHOUSE.length)).map((shot) => ({ ...blankShot(newId('s', 9)), ...shot, cast: film.cast.filter((id) => /robot/i.test(shot.picture) && /robot|tin/i.test(characters.get(id)?.look ?? '')) }))
        : plainStoryboard(film.premise, film.length, () => newId('s', 9));
      film.shots = drafted.map(blank);
      film.source = demo ? 'model' : 'plain';
      if (demo && !film.score) film.score = 'slow piano, sea wind';
      if (demo && film.title === film.premise.split(/[.!?\n]/)[0]?.slice(0, 60).trim()) film.title = "The Lighthouse Keeper's Robot";
      film.notes = demo ? [] : ['This storyboard was made from your sentences (the mock has no language model for it). Edit it to taste.'];
      film.status = 'storyboard';
      film.message = null;
      film.writeAt = null;
      if (film.pictures) drawKeys(film);
    }
    if (film.status === 'scheduled' && film.startAt !== null && t >= film.startAt) startFilming(film, film.startAt);
    if (film.status === 'filming') {
      const ends = film.shots.flatMap((shot) => [shot.keyAt ?? 0, shot.narration.trim() ? (shot.voiceAt ?? Infinity) : 0, shot.sound.trim() ? (shot.sfxAt ?? Infinity) : 0, ...shot.takes.map((take) => take.end)]);
      const last = Math.max(0, ...ends, film.score.trim() ? (film.musicAt ?? Infinity) : 0);
      if (t >= last) {
        film.status = 'assembling';
        film.assembleAt = last + 3;
        film.message = 'Assembling the film';
      } else {
        const filmed = film.shots.filter((shot) => shot.takes.some((take) => take.end <= t)).length;
        film.message = film.mode === 'film' ? `Filming: ${filmed} of ${film.shots.length} shots` : 'Making the pictures and the narration';
      }
    }
    if (film.status === 'assembling' && film.assembleAt !== null && t >= film.assembleAt) {
      for (const shot of film.shots) {
        const chosen = shot.takes[shot.take];
        if (shot.takes.length && (!chosen || chosen.end > t)) shot.take = shot.takes.length - 1;
      }
      const { lengths, spoken } = lengthsOf(film);
      film.cut = { n: (film.cut?.n ?? 0) + 1, seconds: filmTimeline(lengths, spoken, film.mix.crossfade).total, at: film.assembleAt, sig: cutSig(film) };
      film.status = 'done';
      film.message = null;
      film.assembleAt = null;
    }
  };

  const part = (film: MockFilm, at: number | null, url: string, rev = 1, span = 1.2): FilmPart => {
    if (at === null) return { state: 'none', job_id: null, progress: 0, url: null, error: null };
    const t = now();
    if (at <= t) return { state: 'ready', job_id: null, progress: 1, url: `/v1/films/${film.id}/${url}?v=${rev}`, error: null };
    return { state: at - t < span ? 'working' : 'waiting', job_id: null, progress: Math.max(0, Math.min(0.99, 1 - (at - t) / span)), url: null, error: null };
  };
  const takeView = (film: MockFilm, shot: MockShot, take: MockTake): FilmTake => {
    const t = now();
    const state = take.end <= t ? 'ready' : take.start <= t ? 'working' : 'waiting';
    return { n: take.n, state, job_id: null, progress: state === 'ready' ? 1 : state === 'working' ? Math.min(0.99, (t - take.start) / (take.end - take.start)) : 0, url: state === 'ready' ? `/v1/films/${film.id}/shots/${shot.id}/takes/${take.n}` : null, error: null, seconds: state === 'ready' ? take.clips * 5 : null, clips: take.clips, verdict: null };
  };
  const narratorName = (film: MockFilm): string | null => (film.narrator.character ? (characters.get(film.narrator.character)?.name ?? null) : film.narrator.voice ? (VOICE_NAMES[film.narrator.voice] ?? film.narrator.voice) : null);
  const progressOf = (film: MockFilm): Film['progress'] => {
    const t = now();
    const takes = film.mode === 'film' ? film.shots.flatMap((shot) => shot.takes.slice(-1)) : [];
    const { lengths } = lengthsOf(film);
    const total = film.mode === 'film' ? film.shots.reduce((sum, shot, index) => sum + (shot.takes[shot.takes.length - 1]?.clips ?? clipsNeeded(lengths[index] as number, 2)), 0) : 0;
    const done = takes.reduce((sum, take) => sum + (take.end <= t ? take.clips : take.start <= t ? Math.floor(((t - take.start) / (take.end - take.start)) * take.clips) : 0), 0);
    return {
      shots: film.shots.length, filmed: film.mode === 'film' ? film.shots.filter((shot) => shot.takes.some((take) => take.end <= t)).length : film.shots.filter((shot) => shot.keyAt !== null && shot.keyAt <= t).length,
      pictures: film.shots.filter((shot) => shot.keyAt !== null && shot.keyAt <= t).length, spoken: film.shots.filter((shot) => shot.voiceAt !== null && shot.voiceAt <= t).length,
      clips_total: total, clips_done: done, eta_s: film.status === 'filming' && film.mode === 'film' ? filmEta(total - done, 8) : null,
    };
  };
  const viewFilm = (film: MockFilm): Film => {
    settle(film);
    const { lengths, spoken } = lengthsOf(film);
    const timeline = filmTimeline(lengths, spoken, film.mix.crossfade);
    const shots: FilmShotView[] = film.shots.map((shot, index) => {
      const { keyAt, keyRev, keySig: sig, voiceAt, voiceSeconds, sfxAt, takes, ...plain } = shot;
      return {
        ...plain, index, keyframe: part(film, keyAt, `shots/${shot.id}/picture`, keyRev), keyframe_stale: keyAt !== null && keyAt <= now() && sig !== keySig(film, shot),
        voice: { ...part(film, shot.narration.trim() ? voiceAt : null, `shots/${shot.id}/voice`), seconds: voiceAt !== null && voiceAt <= now() ? voiceSeconds : null },
        takes: takes.map((take) => takeView(film, shot, take)), sfx: part(film, shot.sound.trim() ? sfxAt : null, `shots/${shot.id}/sound`),
        start: (timeline.shots[index] as { start: number }).start, length: lengths[index] as number,
      };
    });
    return {
      id: film.id, object: 'film', title: film.title, premise: film.premise, length: film.length, style: film.style, score: film.score, mode: film.mode, aspect: film.aspect, resolution: film.resolution,
      narrator: film.narrator, narrator_name: narratorName(film),
      cast: film.cast.map((id) => {
        const c = characters.get(id);
        return { id, name: c?.name ?? 'Deleted character', available: !!c, portrait_url: c ? pictureUrl(c, 'portrait') : null };
      }),
      status: film.status, message: film.message, notes: film.notes, storyboard_source: film.source, shots,
      music: { ...part(film, film.score.trim() ? film.musicAt : null, 'music', 1, 6), seconds: film.musicAt !== null && film.musicAt <= now() ? Math.ceil(timeline.total + 2) : null },
      mix: film.mix, seconds: timeline.total, start_at: film.startAt, progress: progressOf(film),
      cut: film.cut ? { job_id: `vid_mockfilm${film.id.slice(-6)}${film.cut.n}`, seconds: film.cut.seconds, url: `/v1/films/${film.id}/cut?v=${film.cut.n}`, poster_url: `/v1/films/${film.id}/cut/poster?v=${film.cut.n}`, subtitles_url: `/v1/films/${film.id}/subtitles`, made_at: film.cut.at } : null,
      cut_stale: film.cut !== null && film.cut.sig !== cutSig(film), owner: 'you', created_at: film.created, updated_at: film.updated,
    };
  };
  const summaryOf = (film: MockFilm): FilmSummary => {
    const view = viewFilm(film);
    return { id: film.id, object: 'film', title: film.title, status: film.status, message: film.message, length: film.length, mode: film.mode, shots: film.shots.length, filmed: view.progress.filmed, seconds: view.seconds, poster_url: view.cut?.poster_url ?? view.shots.find((shot) => shot.keyframe.url)?.keyframe.url ?? null, start_at: film.startAt, created_at: film.created, updated_at: film.updated };
  };
  const filmOf = (ctx: Ctx): MockFilm | Response => {
    const film = films.get(ctx.params['id'] ?? '');
    if (!film) return err(404, 'not_found', 'Unknown film');
    settle(film);
    return film;
  };
  const shotOf = (film: MockFilm, ctx: Ctx): MockShot | Response => film.shots.find((shot) => shot.id === ctx.params['shot']) ?? err(404, 'not_found', 'Unknown shot');
  const choice = <T extends string | number>(body: Record<string, unknown>, field: string, choices: readonly T[], fallback: T): T | Response => {
    const value = body[field];
    if (value === undefined || value === null) return fallback;
    return (choices as readonly unknown[]).includes(value) ? (value as T) : bad(`${field} must be one of: ${choices.join(', ')}`, field);
  };
  const castIds = (raw: unknown): string[] | Response => {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw) || raw.some((id) => typeof id !== 'string')) return bad('cast must be a list of character ids', 'cast');
    if (raw.length > FILM_LIMITS.cast) return bad(`A film has at most ${FILM_LIMITS.cast} cast members`, 'cast');
    return raw.some((id) => !characters.has(id as string)) ? err(404, 'not_found', 'Unknown character') : [...new Set(raw as string[])];
  };
  const EDITABLE: FilmStatus[] = ['storyboard', 'done', 'failed', 'cancelled', 'scheduled'];

  // A finished film and one still at its storyboard, so the page has something to show.
  const seedFilm = (title: string, premise: string, done: boolean): void => {
    const at = now() - (done ? 7200 : 600);
    const film: MockFilm = {
      id: newId('film_'), title, premise, length: done ? 30 : 60, style: 'gouache storybook', score: 'slow piano, sea wind', mode: 'film', aspect: '16:9', resolution: '480p', narrator: { voice: 'bm_george' }, cast: [pip.id],
      status: done ? 'done' : 'storyboard', message: null, notes: [], source: 'model', shots: [], musicAt: done ? at : null, mix: { ...FILM_MIX_DEFAULT }, startAt: null, writeAt: null, assembleAt: null, cut: null, pictures: true, created: at, updated: at,
    };
    film.shots = LIGHTHOUSE.slice(0, done ? 6 : 12).map((shot, index) => ({
      ...blankShot(newId('s', 9)), ...shot, cast: /robot/.test(shot.picture) ? [pip.id] : [], keyAt: at, keyRev: 1, keySig: '', voiceAt: done ? at : null, voiceSeconds: done ? Math.max(1.2, narrationEstimate(shot.narration)) : null,
      sfxAt: done && shot.sound ? at : null, takes: done ? [{ n: 1, start: at, end: at, clips: 1 }, ...(index === 3 ? [{ n: 2, start: at, end: at, clips: 1 }] : [])] : [],
    }));
    for (const shot of film.shots) shot.keySig = keySig(film, shot);
    if (done) {
      const { lengths, spoken } = lengthsOf(film);
      film.cut = { n: 1, seconds: filmTimeline(lengths, spoken, film.mix.crossfade).total, at, sig: '' };
      film.cut.sig = cutSig(film);
    }
    films.set(film.id, film);
  };
  seedFilm('The Night Baker', 'Captain Biscuit bakes one last pie at a lighthouse before the moon comes up.', true);
  seedFilm("The Lighthouse Keeper's Robot", 'A small tin robot keeps a lighthouse. One evening a lost boat knocks at the door, and the robot turns the lamp to guide it home.', false);
  void biscuit;

  router.get('/v1/films', () => json({ object: 'list', data: [...films.values()].sort((a, b) => b.updated - a.updated).map(summaryOf), limit: 50 }));
  router.post('/v1/films', ({ body }) => {
    const premise = str(body['premise'], FILM_LIMITS.premise);
    if (premise.length < 8) return bad('Write the premise: a sentence or a paragraph about the film', 'premise');
    const length = choice(body, 'length', FILM_LENGTHS, 60);
    const mode = choice(body, 'mode', FILM_MODES, 'film');
    const aspect = choice(body, 'aspect', FILM_ASPECTS, '16:9');
    const resolution = choice(body, 'resolution', FILM_RESOLUTIONS, '480p');
    const cast = castIds(body['cast']);
    for (const value of [length, mode, aspect, resolution, cast]) if (value instanceof Response) return value;
    const narrator = (typeof body['narrator'] === 'object' && body['narrator'] !== null ? body['narrator'] : {}) as FilmNarrator;
    if (narrator.character && !characters.has(narrator.character)) return err(404, 'not_found', 'Unknown character');
    const film: MockFilm = {
      id: newId('film_'), title: str(body['title'], FILM_LIMITS.title) || premise.split(/[.!?\n]/)[0]?.slice(0, 60).trim() || 'Untitled film', premise, length: length as FilmLength, style: str(body['style'], FILM_LIMITS.style),
      score: str(body['score'], FILM_LIMITS.score), mode: mode as FilmMode, aspect: aspect as FilmAspect, resolution: resolution as FilmResolution, narrator: narrator.character ? { character: narrator.character } : narrator.voice ? { voice: narrator.voice } : {},
      cast: cast as string[], status: 'writing', message: 'Writing the storyboard', notes: [], source: null, shots: [], musicAt: null, mix: { ...FILM_MIX_DEFAULT }, startAt: null, writeAt: now() + 2.5, assembleAt: null, cut: null,
      pictures: body['pictures'] !== false, created: now(), updated: now(),
    };
    films.set(film.id, film);
    return json(viewFilm(film), 201);
  });
  router.get('/v1/films/:id', (ctx) => {
    const film = filmOf(ctx);
    return film instanceof Response ? film : json(viewFilm(film));
  });
  router.patch('/v1/films/:id', (ctx) => {
    const film = filmOf(ctx);
    if (film instanceof Response) return film;
    const body = ctx.body;
    const rawShots = body['shots'];
    const storyboard = ['title', 'style', 'score', 'mode', 'aspect', 'resolution', 'cast', 'narrator'].some((field) => body[field] !== undefined)
      || (Array.isArray(rawShots) && (rawShots.length !== film.shots.length || rawShots.some((raw, index) => {
        const before = film.shots[index] as MockShot;
        const shot = raw as Record<string, unknown>;
        return shot?.['id'] !== before.id || (['narration', 'picture', 'motion', 'sound', 'seconds'] as const).some((field) => shot[field] !== undefined && shot[field] !== before[field]) || (shot['cast'] !== undefined && JSON.stringify(shot['cast']) !== JSON.stringify(before.cast));
      })));
    if (storyboard && !EDITABLE.includes(film.status)) return err(409, 'conflict', film.status === 'writing' ? 'The storyboard is still being written' : 'This film is being made: stop it before changing the storyboard (the timeline can be nudged any time)');
    const mode = choice(body, 'mode', FILM_MODES, film.mode);
    const aspect = choice(body, 'aspect', FILM_ASPECTS, film.aspect);
    const resolution = choice(body, 'resolution', FILM_RESOLUTIONS, film.resolution);
    for (const value of [mode, aspect, resolution]) if (value instanceof Response) return value;
    let nextShots: MockShot[] | null = null;
    if (rawShots !== undefined) {
      if (!Array.isArray(rawShots) || rawShots.length < 1 || rawShots.length > FILM_LIMITS.shots) return bad(`shots must be a list of 1 to ${FILM_LIMITS.shots} shots`, 'shots');
      const byId = new Map(film.shots.map((shot) => [shot.id, shot]));
      nextShots = [];
      for (const [index, raw] of (rawShots as Record<string, unknown>[]).entries()) {
        const before = typeof raw?.['id'] === 'string' ? byId.get(raw['id']) : undefined;
        const shot: MockShot = before ? { ...before } : blank(blankShot(newId('s', 9)));
        for (const field of ['narration', 'picture', 'motion', 'sound'] as const) if (raw[field] !== undefined) shot[field] = str(raw[field], FILM_LIMITS[field]);
        if (Array.isArray(raw['cast'])) shot.cast = (raw['cast'] as string[]).filter((id) => film.cast.includes(id));
        for (const field of ['seconds', 'hold', 'offset'] as const) if (typeof raw[field] === 'number') shot[field] = Math.round((raw[field] as number) * 100) / 100;
        if (raw['take'] !== undefined && raw['take'] !== null) {
          if (typeof raw['take'] !== 'number' || !Number.isInteger(raw['take']) || raw['take'] < 0 || (raw['take'] >= shot.takes.length && raw['take'] !== 0)) return bad(`Shot ${index + 1}: take must be the number of one of its takes`, 'shots');
          shot.take = raw['take'];
        }
        if (!shot.narration && !shot.picture) return bad(`Shot ${index + 1} is empty: give it a picture or a line`, 'shots');
        // A line that changed is spoken again at the next roll.
        if (before && before.narration !== shot.narration) Object.assign(shot, { voiceAt: null, voiceSeconds: null });
        nextShots.push(shot);
      }
    }
    if (body['mix'] !== undefined) {
      const raw = (body['mix'] ?? {}) as Record<string, unknown>;
      const mix = { ...film.mix };
      for (const field of ['narration', 'music', 'sound'] as const) {
        if (raw[field] === undefined) continue;
        if (typeof raw[field] !== 'number' || (raw[field] as number) < 0 || (raw[field] as number) > 1.5) return bad(`mix.${field} must be a number from 0 to 1.5`, 'mix');
        mix[field] = raw[field] as number;
      }
      if (raw['crossfade'] !== undefined) {
        if (typeof raw['crossfade'] !== 'number' || raw['crossfade'] < 0 || raw['crossfade'] > FILM_LIMITS.crossfade_max_s) return bad(`mix.crossfade must be a number from 0 to ${FILM_LIMITS.crossfade_max_s}`, 'mix');
        mix.crossfade = raw['crossfade'];
      }
      if (typeof raw['duck'] === 'boolean') mix.duck = raw['duck'];
      if (typeof raw['subtitles'] === 'boolean') mix.subtitles = raw['subtitles'];
      film.mix = mix;
    }
    if (body['cast'] !== undefined) {
      const cast = castIds(body['cast']);
      if (cast instanceof Response) return cast;
      film.cast = cast;
    }
    if (typeof body['title'] === 'string' && body['title'].trim()) film.title = str(body['title'], FILM_LIMITS.title);
    if (body['style'] !== undefined) film.style = str(body['style'], FILM_LIMITS.style);
    if (body['score'] !== undefined) {
      const score = str(body['score'], FILM_LIMITS.score);
      if (score !== film.score) film.musicAt = null;
      film.score = score;
    }
    Object.assign(film, { mode, aspect, resolution });
    if (nextShots) film.shots = nextShots;
    if (film.status === 'storyboard' && film.pictures) drawKeys(film);
    film.updated = now();
    return json(viewFilm(film));
  });
  router.delete('/v1/films/:id', (ctx) => {
    const film = filmOf(ctx);
    if (film instanceof Response) return film;
    films.delete(film.id);
    return json({ id: film.id, deleted: true });
  });
  router.post('/v1/films/:id/storyboard', (ctx) => {
    const film = filmOf(ctx);
    if (film instanceof Response) return film;
    if (!EDITABLE.includes(film.status)) return err(409, 'conflict', 'This film is being made: stop it before writing the storyboard again');
    if (ctx.body['premise'] !== undefined) {
      const premise = str(ctx.body['premise'], FILM_LIMITS.premise);
      if (premise.length < 8) return bad('Write the premise: a sentence or a paragraph about the film', 'premise');
      film.premise = premise;
    }
    Object.assign(film, { shots: [], status: 'writing', message: 'Writing the storyboard', writeAt: now() + 2.5, startAt: null, musicAt: null, updated: now() });
    return json(viewFilm(film));
  });
  router.post('/v1/films/:id/roll', (ctx) => {
    const film = filmOf(ctx);
    if (film instanceof Response) return film;
    if (film.status === 'writing') return err(409, 'conflict', 'The storyboard is still being written');
    if (film.status === 'filming' || film.status === 'assembling') return err(409, 'conflict', 'This film is already being made');
    if (!film.shots.length) return err(409, 'conflict', 'This film has no shots yet');
    const mode = choice(ctx.body, 'mode', FILM_MODES, film.mode);
    if (mode instanceof Response) return mode;
    film.mode = mode;
    const startAt = ctx.body['start_at'];
    if (startAt !== undefined && startAt !== null && typeof startAt !== 'number') return bad('start_at must be a time in seconds since 1970', 'start_at');
    film.message = null;
    film.updated = now();
    if (typeof startAt === 'number' && startAt > now() + 5) {
      film.status = 'scheduled';
      film.startAt = startAt;
    } else startFilming(film, now());
    return json(viewFilm(film), 202);
  });
  router.post('/v1/films/:id/cancel', (ctx) => {
    const film = filmOf(ctx);
    if (film instanceof Response) return film;
    if (film.status === 'writing') return err(409, 'conflict', 'The storyboard is still being written');
    if (['filming', 'assembling', 'scheduled'].includes(film.status)) {
      const t = now();
      for (const shot of film.shots) {
        shot.takes = shot.takes.filter((take) => take.end <= t);
        if (shot.take >= shot.takes.length) shot.take = Math.max(0, shot.takes.length - 1);
        if (shot.voiceAt !== null && shot.voiceAt > t) Object.assign(shot, { voiceAt: null, voiceSeconds: null });
        if (shot.sfxAt !== null && shot.sfxAt > t) shot.sfxAt = null;
        if (shot.keyAt !== null && shot.keyAt > t) shot.keyAt = null;
      }
      if (film.musicAt !== null && film.musicAt > t) film.musicAt = null;
      Object.assign(film, { status: 'cancelled', message: 'Stopped. Roll camera carries on where it stopped.', startAt: null, assembleAt: null, updated: t });
    }
    return json(viewFilm(film));
  });
  router.post('/v1/films/:id/assemble', (ctx) => {
    const film = filmOf(ctx);
    if (film instanceof Response) return film;
    if (!['storyboard', 'done', 'failed', 'cancelled'].includes(film.status)) return err(409, 'conflict', film.status === 'assembling' ? 'This film is already being assembled' : 'This film is being made: it is assembled when the last shot is done');
    const missing = film.shots.findIndex((shot) => shot.keyAt === null || shot.keyAt > now());
    if (!film.shots.length || missing >= 0) return err(409, 'conflict', `Shot ${missing + 1} has no picture yet: a film needs a picture for every shot`);
    Object.assign(film, { status: 'assembling', message: 'Assembling the film', assembleAt: now() + 3, updated: now() });
    return json(viewFilm(film), 202);
  });
  router.post('/v1/films/:id/shots/:shot/picture', (ctx) => {
    const film = filmOf(ctx);
    if (film instanceof Response) return film;
    const shot = shotOf(film, ctx);
    if (shot instanceof Response) return shot;
    if (film.status === 'writing' || film.status === 'assembling') return err(409, 'conflict', 'Wait until the film is no longer being written or assembled');
    if (!shot.picture.trim()) return bad('This shot has no picture prompt', 'picture');
    drawKeys(film, shot);
    film.updated = now();
    return json(viewFilm(film), 202);
  });
  router.post('/v1/films/:id/shots/:shot/retake', (ctx) => {
    const film = filmOf(ctx);
    if (film instanceof Response) return film;
    const shot = shotOf(film, ctx);
    if (shot instanceof Response) return shot;
    if (film.status === 'writing' || film.status === 'assembling') return err(409, 'conflict', 'Wait until the film is no longer being written or assembled');
    if (film.mode !== 'film') return err(409, 'conflict', 'This film is an animatic (pictures only): switch it to moving shots to film a take');
    if (shot.keyAt === null || shot.keyAt > now()) return err(409, 'conflict', 'This shot has no picture yet: a take starts from it');
    if (shot.takes.some((take) => take.end > now())) return err(409, 'conflict', 'A take of this shot is already being filmed');
    const clips = shot.takes[0]?.clips ?? 1;
    shot.takes.push({ n: (shot.takes[shot.takes.length - 1]?.n ?? 0) + 1, start: now() + 1, end: now() + 1 + CLIP_S * clips, clips });
    // The new take goes on the timeline (the server puts it there when it is done).
    shot.take = shot.takes.length - 1;
    Object.assign(film, { status: 'filming', message: null, startAt: null, updated: now() });
    return json(viewFilm(film), 202);
  });

  const frame = (film: MockFilm): [number, number] => FILM_PICTURE[film.aspect];
  const scene = (film: MockFilm, shot: MockShot): string => `${shot.picture} ${film.style}`;
  router.get('/v1/films/:id/shots/:shot/picture', (ctx) => {
    const film = filmOf(ctx);
    if (film instanceof Response) return film;
    const shot = shotOf(film, ctx);
    if (shot instanceof Response) return shot;
    if (shot.keyAt === null || shot.keyAt > now()) return err(404, 'not_found', 'This has not been made yet');
    const [w, h] = frame(film);
    return text(sceneSvg(scene(film, shot), shot.keyRev, w / 2, h / 2), 'image/svg+xml');
  });
  router.get('/v1/films/:id/shots/:shot/takes/:n', (ctx) => {
    const film = filmOf(ctx);
    if (film instanceof Response) return film;
    const shot = shotOf(film, ctx);
    if (shot instanceof Response) return shot;
    const take = shot.takes.find((entry) => entry.n === Number(ctx.params['n']));
    if (!take || take.end > now()) return err(404, 'not_found', 'This has not been made yet');
    const [w, h] = FILM_FRAME[film.resolution][film.aspect];
    return text(sceneClipSvg(scene(film, shot), shot.keyRev + take.n * 7, w, h, 5), 'image/svg+xml');
  });
  for (const what of ['voice', 'sound'] as const) {
    router.get(`/v1/films/:id/shots/:shot/${what}`, (ctx) => {
      const film = filmOf(ctx);
      if (film instanceof Response) return film;
      const shot = shotOf(film, ctx);
      if (shot instanceof Response) return shot;
      const at = what === 'voice' ? shot.voiceAt : shot.sfxAt;
      if (at === null || at > now()) return err(404, 'not_found', 'This has not been made yet');
      return binary(synthWav(shot.id.length * 7 + shot.narration.length, what === 'voice' ? (shot.voiceSeconds ?? 2) : 2, what === 'voice' ? 'speech' : 'sfx').bytes, 'audio/wav');
    });
  }
  router.get('/v1/films/:id/music', (ctx) => {
    const film = filmOf(ctx);
    if (film instanceof Response) return film;
    if (film.musicAt === null || film.musicAt > now()) return err(404, 'not_found', 'This has not been made yet');
    return binary(synthWav(film.title.length, 6, 'sfx').bytes, 'audio/wav');
  });
  router.get('/v1/films/:id/cut', (ctx) => {
    const film = filmOf(ctx);
    if (film instanceof Response) return film;
    const first = film.shots[0];
    if (!film.cut || !first) return err(404, 'not_found', 'This film has not been assembled yet');
    const [w, h] = FILM_FRAME[film.resolution][film.aspect];
    return text(sceneClipSvg(scene(film, first), first.keyRev, w, h, film.cut.seconds), 'image/svg+xml');
  });
  router.get('/v1/films/:id/cut/poster', (ctx) => {
    const film = filmOf(ctx);
    if (film instanceof Response) return film;
    const first = film.shots[0];
    if (!film.cut || !first) return err(404, 'not_found', 'This film has not been assembled yet');
    const [w, h] = FILM_FRAME[film.resolution][film.aspect];
    return text(sceneSvg(scene(film, first), first.keyRev, w, h), 'image/svg+xml');
  });
  router.get('/v1/films/:id/subtitles', (ctx) => {
    const film = filmOf(ctx);
    if (film instanceof Response) return film;
    if (!film.cut) return err(404, 'not_found', 'This has not been made yet');
    const { lengths, spoken } = lengthsOf(film);
    const timeline = filmTimeline(lengths, spoken, film.mix.crossfade);
    return text(filmSubtitles(film.shots.map((shot, index) => ({ text: shot.narration, start: (timeline.shots[index] as { voice_start: number }).voice_start, end: (timeline.shots[index] as { voice_end: number }).voice_end }))), 'application/x-subrip; charset=utf-8');
  });
}
