/**
 * Mock of Library Brain (`/v1/library/brain/*`, apps/server/src/generators/brain.ts) over the mock Library
 * (`mockLibrary` of routes-jobs.ts). What the pretend vision model "saw" is written by hand for the seed results and
 * made from the prompt for anything created later; results are "looked at" one after another over the first seconds,
 * so the counter moves. Search, likeness and suggestions use the same pure code as the server (@moonpie/shared).
 */
import {
  BRAIN_ROUTES, BRAIN_SOURCE_WORDS, cleanAutoTag, collectionNameFor, coverage, foldWords, likeness, meaningWords, queryWords, stemWord,
  type BrainItem, type BrainReel, type BrainResult, type BrainSearchResponse, type BrainSource, type BrainStatus, type BrainSuggestions, type BrainWhy,
} from '@moonpie/shared';
import { animatedSvg } from './media';
import { binary, err, json } from './router';
import type { MockFlags, Router } from './router';
import { mockLibrary, type MockLibraryRow } from './routes-jobs';

/** What the model wrote, by a phrase of the result's name or prompt (and its kind, where the same name has several). */
const SEEN: { match: RegExp; kind?: string; description: string; tags: string[] }[] = [
  { match: /tin (toy )?robot/i, kind: 'image', description: 'A small blue tin robot with a riveted body holds a copper watering can; front view on a plain background, toy-like and friendly.', tags: ['robot', 'watering can', 'blue', 'toy', 'tin'] },
  { match: /tin (toy )?robot/i, kind: 'cutout', description: 'The blue tin robot cut out on a transparent background, watering can in hand.', tags: ['robot', 'watering can', 'blue', 'cut-out'] },
  { match: /tin (toy )?robot/i, kind: '3d', description: 'A 3D model of a tin toy robot holding a watering can: riveted body, short legs, about 8k faces.', tags: ['robot', 'watering can', 'toy', 'low-poly'] },
  { match: /lighthouse/i, description: 'A white lighthouse on a sea stack at dusk; the sea is smoothed to mist by a long exposure.', tags: ['lighthouse', 'sea', 'dusk', 'long exposure', 'rock'] },
  { match: /bakery/i, description: 'A bakery window at night, lit warm from inside, with snow falling in the street.', tags: ['bakery', 'window', 'night', 'snow', 'warm light'] },
  { match: /observatory/i, description: 'A tiny observatory cut open to show its telescope and stairs, drawn isometric in soft clay.', tags: ['observatory', 'telescope', 'isometric', 'clay', 'low-poly'] },
  { match: /gas giant|ringed planet/i, description: 'A ringed gas giant rises over the icy horizon of a moon; deep blue and orange.', tags: ['planet', 'rings', 'moon', 'space', 'night'] },
  { match: /compass/i, kind: 'image', description: 'A brass pocket compass lying on a walnut desk, shot very close.', tags: ['compass', 'brass', 'desk', 'macro'] },
  { match: /compass/i, kind: '3d', description: 'A 3D model of a round pocket compass with a hinged lid.', tags: ['compass', 'brass', 'low-poly'] },
  { match: /fox/i, description: 'Frames of a red fox seen from the side, trotting through fresh snow at night.', tags: ['fox', 'snow', 'night', 'side view', 'animal'] },
  { match: /campfire/i, description: 'Frames of a campfire at night with sparks drifting up into the dark.', tags: ['campfire', 'fire', 'night', 'sparks'] },
  { match: /hatch/i, description: 'A heavy metal hatch slams shut and echoes in a large room.', tags: ['metal', 'door', 'slam', 'echo'] },
  { match: /rain on a tin roof/i, description: 'Steady rain drumming on a tin roof, with traffic far away.', tags: ['rain', 'roof', 'traffic', 'night'] },
  { match: /chime/i, description: 'A short, bright chime that says something worked.', tags: ['chime', 'bright', 'interface'] },
  { match: /render is ready/i, description: 'A calm voice says that a render is ready and saved to the gallery.', tags: ['speech', 'notification', 'calm'] },
  { match: /good morning/i, description: 'A warm voice says good morning and starts a summary of the night.', tags: ['speech', 'morning', 'briefing'] },
];

const SOURCE: Record<string, BrainSource> = { image: 'picture', cutout: 'picture', '3d': 'preview', video: 'frames', avatar: 'frames', sound: 'words', music: 'words', voice: 'words' };

interface Written {
  description: string;
  by: 'model' | 'you' | null;
  tags: string[];
  removed: Set<string>;
  /** Epoch ms from which it counts as looked at. */
  at: number;
}

export function registerBrain(router: Router, flags: MockFlags): void {
  const written = new Map<string, Written>();
  const dismissed = new Set<string>();
  const prefs = { mine: true, weekly_reel: false };
  const reel: { state: BrainReel['state']; at: number; items: number } = { state: 'none', at: 0, items: 0 };
  const started = Date.now();
  let forgottenAt = 0;

  const rows = (): MockLibraryRow[] => (flags.empty ? [] : mockLibrary.rows());
  /** The record of a result, made the first time it is asked for. Seed results are looked at in turn; later ones after a few seconds. */
  const of = (row: MockLibraryRow, order: number): Written => {
    let w = written.get(row.id);
    if (w) return w;
    const text = `${row.name ?? ''} ${row.prompt} ${row.heard}`;
    const known = SEEN.find((s) => s.match.test(text) && (!s.kind || s.kind === row.kind));
    const words = meaningWords(row.prompt || row.heard, 6);
    const seed = row.created * 1000 < started - 5000;
    w = {
      description: known?.description ?? (row.prompt ? `${row.prompt.replace(/\.$/, '')}.` : row.heard ? `A voice says: "${row.heard.slice(0, 80)}"` : ''),
      by: 'model',
      tags: known?.tags ?? foldWords(row.prompt || row.heard).split(' ').filter((word) => word.length > 3 && words.includes(stemWord(word))).slice(0, 5).map((t) => cleanAutoTag(t)).filter((t): t is string => t !== null),
      removed: new Set(),
      // The newest ten seed results are done already; the rest follow one every two seconds.
      at: seed ? started + Math.max(0, order - 9) * 2000 : row.created * 1000 + 6000,
    };
    written.set(row.id, w);
    return w;
  };
  const all = (): { row: MockLibraryRow; w: Written; looked: boolean }[] => rows().map((row, i) => {
    const w = of(row, i);
    return { row, w, looked: prefs.mine && Date.now() >= Math.max(w.at, forgottenAt) };
  });
  const item = (entry: { row: MockLibraryRow; w: Written; looked: boolean }): BrainItem => ({
    job_id: entry.row.id,
    state: entry.looked ? 'looked' : 'waiting',
    description: entry.looked || entry.w.by === 'you' ? entry.w.description : '',
    description_by: entry.w.by === 'you' ? 'you' : entry.looked && entry.w.description ? 'model' : null,
    source: entry.looked ? (SOURCE[entry.row.kind] ?? 'prompt') : null,
    auto_tags: entry.looked ? entry.w.tags.filter((t) => !entry.w.removed.has(t) && !entry.row.tags.some((own) => own.toLowerCase() === t)) : [],
    heard: entry.row.heard.slice(0, 400),
    model: entry.looked ? 'qwen3.8-27b' : null,
    looked_at: entry.looked ? entry.w.at / 1000 : null,
    error: null,
  });
  const find = (id: string | undefined) => all().find((entry) => entry.row.id === id) ?? null;
  const result = (entry: { row: MockLibraryRow; w: Written; looked: boolean }, why: BrainWhy, score: number): BrainResult => ({ job: entry.row.view(), item: item(entry), why, score: Math.round(score * 1000) / 1000 });

  const status = (): BrainStatus => {
    const entries = all();
    const looked = entries.filter((e) => e.looked).length;
    const counts = new Map<string, number>();
    for (const e of entries) for (const tag of item(e).auto_tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    const left = entries.length - looked;
    return {
      enabled: true, mine: prefs.mine, weekly_reel: prefs.weekly_reel, total: entries.length, looked, failed: 0,
      state: !prefs.mine ? 'off' : left > 0 ? 'indexing' : 'idle',
      note: !prefs.mine ? 'You have switched the looking off for your results. Search still reads prompts, names, words and your tags.' : left > 0 ? 'Looking when the model is idle.' : 'Everything has been looked at.',
      model: 'Qwen3.8 27B', model_loaded: true, meaning: false,
      tags: [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 60).map(([tag, count]) => ({ tag, count })),
    };
  };

  const whyOf = (stems: string[], entry: { row: MockLibraryRow; w: Written; looked: boolean }): BrainWhy => {
    const it = item(entry);
    const hit = (tags: string[]): string | null => tags.find((tag) => foldWords(tag).split(' ').map(stemWord).every((stem) => stems.includes(stem))) ?? null;
    const auto = hit(it.auto_tags);
    const yours = hit(entry.row.tags);
    const whole = (tag: string | null): boolean => tag !== null && foldWords(tag).split(' ').length >= stems.length;
    if (whole(yours)) return { kind: 'your_tag', text: `your tag: ${yours}` };
    if (whole(auto)) return { kind: 'tag', text: `tag: ${auto}` };
    const seen = coverage(stems, it.description);
    const heard = coverage(stems, entry.row.heard);
    const prompt = coverage(stems, entry.row.prompt);
    const name = coverage(stems, entry.row.name ?? '');
    const top = Math.max(seen, heard, prompt, name);
    if (seen > 0 && seen >= top && (seen >= 0.6 || (!auto && !yours))) return { kind: 'seen', text: BRAIN_SOURCE_WORDS[it.source ?? 'picture'] };
    if (yours) return { kind: 'your_tag', text: `your tag: ${yours}` };
    if (auto) return { kind: 'tag', text: `tag: ${auto}` };
    if (heard > 0 && heard >= top) return { kind: 'heard', text: entry.row.kind === 'music' ? 'lyrics mention it' : 'heard in the speech' };
    if (prompt > 0 && prompt >= name) return { kind: 'prompt', text: 'in its prompt' };
    return { kind: 'name', text: 'in its name' };
  };

  router.get(BRAIN_ROUTES.status, () => json(status()));
  router.patch(BRAIN_ROUTES.prefs, (ctx) => {
    if (typeof ctx.body['mine'] !== 'boolean' && typeof ctx.body['weekly_reel'] !== 'boolean') return err(422, 'invalid_request', 'Say what to change: mine or weekly_reel');
    if (typeof ctx.body['mine'] === 'boolean') prefs.mine = ctx.body['mine'];
    if (typeof ctx.body['weekly_reel'] === 'boolean') prefs.weekly_reel = ctx.body['weekly_reel'];
    return json(status());
  });

  router.get(BRAIN_ROUTES.search, (ctx) => {
    const q = (ctx.query.get('q') ?? '').trim();
    const kinds = (ctx.query.get('kind') ?? '').split(',').filter(Boolean);
    const stems = [...new Set(queryWords(q).map(stemWord))];
    const body: BrainSearchResponse = { q, mode: 'words', total: 0, kinds: {}, results: [] };
    if (!stems.length) return json(body);
    const need = stems.length <= 2 ? 1 : stems.length === 3 ? 0.66 : 0.5;
    const scored: BrainResult[] = [];
    for (const entry of all()) {
      if (kinds.length && !kinds.includes(entry.row.kind)) continue;
      const it = item(entry);
      const cover = coverage(stems, [entry.row.name ?? '', entry.row.prompt, it.description, it.auto_tags.join(' '), entry.row.tags.join(' '), entry.row.heard].join(' '));
      if (cover < need) continue;
      const score = cover * (0.55 + 0.45 * cover) + 0.15 * coverage(stems, `${it.auto_tags.join(' ')} ${entry.row.tags.join(' ')}`) + 0.1 * coverage(stems, it.description);
      scored.push(result(entry, whyOf(stems, entry), score));
    }
    scored.sort((a, b) => b.score - a.score);
    for (const r of scored) body.kinds[r.job.kind] = (body.kinds[r.job.kind] ?? 0) + 1;
    body.total = scored.length;
    body.results = scored.slice(0, Math.max(1, Math.min(100, Number(ctx.query.get('limit') ?? 40) || 40)));
    return json(body);
  });

  router.get(BRAIN_ROUTES.suggestions, () => {
    const entries = all();
    const byTag = new Map<string, string[]>();
    for (const e of entries) for (const tag of item(e).auto_tags) byTag.set(tag, [...(byTag.get(tag) ?? []), e.row.id]);
    const taken = new Set(mockLibrary.collectionNames().map((name) => name.toLowerCase()));
    const collections = [...byTag.entries()]
      .filter(([tag, ids]) => ids.length >= 3 && !dismissed.has(`col:${tag}`) && !taken.has(collectionNameFor(tag).toLowerCase()))
      .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
      .slice(0, 6)
      .map(([tag, ids]) => ({ key: `col:${tag}`, tag, name: collectionNameFor(tag), count: ids.length, sample: ids.slice(0, 4) }));
    // The robot and its cut-out are the same picture.
    const robots = entries.filter((e) => /tin robot/i.test(e.row.name ?? '') && (e.row.kind === 'image' || e.row.kind === 'cutout')).sort((a, b) => a.row.created - b.row.created);
    const duplicates = robots.length > 1 && !dismissed.has('dup:tinrobot') ? [{ key: 'dup:tinrobot', ids: robots.map((e) => e.row.id), jobs: robots.map((e) => e.row.view()) }] : [];
    const body: BrainSuggestions = { collections, duplicates, duplicate_count: duplicates.reduce((sum, group) => sum + group.ids.length - 1, 0), reel: reelView() };
    return json(body);
  });
  router.post(BRAIN_ROUTES.acceptCollection, (ctx) => {
    const tag = cleanAutoTag(ctx.body['tag']);
    if (!tag) return err(422, 'invalid_request', 'tag is required: the tag the collection is made from', undefined, 'tag');
    const ids = all().filter((e) => item(e).auto_tags.includes(tag)).map((e) => e.row.id);
    if (!ids.length) return err(404, 'not_found', 'None of your results carries that tag');
    dismissed.add(`col:${tag}`);
    return json(mockLibrary.createCollection(typeof ctx.body['name'] === 'string' && ctx.body['name'] ? ctx.body['name'] : collectionNameFor(tag), ids), 201);
  });
  router.post(BRAIN_ROUTES.dismiss, (ctx) => {
    const key = typeof ctx.body['key'] === 'string' ? ctx.body['key'] : '';
    if (!/^(col|dup):/.test(key)) return err(422, 'invalid_request', 'key must be the key of a suggestion', undefined, 'key');
    dismissed.add(key);
    return json({ dismissed: key });
  });
  router.post(BRAIN_ROUTES.forget, () => {
    const n = all().filter((e) => e.looked).length;
    for (const w of written.values()) {
      if (w.by !== 'you') w.at = Date.now() + 4000 + Math.random() * 20_000;
      w.removed.clear();
    }
    forgottenAt = Date.now();
    return json({ forgotten: n });
  });

  const reelView = (): BrainReel => {
    if (reel.state === 'making' && Date.now() - reel.at > 3500) reel.state = 'ready';
    const available = rows().filter((r) => r.favorite && ['image', 'cutout', 'video', '3d'].includes(r.kind)).length;
    return { state: reel.state, made_at: reel.state === 'ready' ? reel.at / 1000 : null, items: reel.state === 'ready' ? reel.items : 0, seconds: reel.state === 'ready' ? Math.min(30, reel.items * 6) : null, available, error: null };
  };
  router.get(BRAIN_ROUTES.reel, () => json(reelView()));
  router.post(BRAIN_ROUTES.reel, () => {
    const available = reelView().available;
    if (available < 2) return err(409, 'conflict', 'A reel is cut from your starred pictures and videos: star at least two first');
    Object.assign(reel, { state: 'making', at: Date.now(), items: Math.min(10, available) });
    return json(reelView(), 202);
  });
  // Nothing here can encode MP4: the mock's reel is an animated picture, which the page shows in place of the video.
  router.get(BRAIN_ROUTES.reelVideo, () => (reelView().state === 'ready' ? binary(new TextEncoder().encode(animatedSvg('This week in your Library', 4242, 1280, 720, 30)), 'image/svg+xml') : err(404, 'not_found', 'No reel yet')));

  router.get(BRAIN_ROUTES.similar, (ctx) => {
    const entry = find(ctx.params['id']);
    if (!entry) return err(404, 'not_found', 'No such result in your Library');
    const self = item(entry);
    const mine = { tags: [...self.auto_tags, ...entry.row.tags], description: `${self.description} ${entry.row.prompt} ${entry.row.name ?? ''}` };
    const scored = all()
      .filter((other) => other.row.id !== entry.row.id)
      .map((other) => {
        const it = item(other);
        const score = likeness(mine, { tags: it.auto_tags, description: `${it.description} ${other.row.prompt}` });
        const shared = it.auto_tags.find((tag) => mine.tags.includes(tag));
        return result(other, shared ? { kind: 'tag', text: `tag: ${shared}` } : { kind: 'seen', text: 'looks or reads alike' }, score);
      })
      .filter((r) => r.score >= 0.12)
      .sort((a, b) => b.score - a.score);
    return json({ id: entry.row.id, mode: 'words', results: scored.slice(0, Math.max(1, Math.min(48, Number(ctx.query.get('limit') ?? 12) || 12))) });
  });
  router.post(BRAIN_ROUTES.look, (ctx) => {
    const entry = find(ctx.params['id']);
    if (!entry) return err(404, 'not_found', 'No such result in your Library');
    if (!prefs.mine) return err(409, 'conflict', 'You have switched the looking off for your results. Switch it on first.');
    entry.w.at = Date.now() - 1;
    forgottenAt = Math.min(forgottenAt, entry.w.at);
    return json(item({ ...entry, looked: true }));
  });
  router.put(BRAIN_ROUTES.description, (ctx) => {
    const entry = find(ctx.params['id']);
    if (!entry) return err(404, 'not_found', 'No such result in your Library');
    const description = ctx.body['description'];
    if (typeof description !== 'string' || description.length > 1000) return err(422, 'invalid_request', 'description must be text of at most 1000 characters', undefined, 'description');
    Object.assign(entry.w, { description: description.replace(/\s+/g, ' ').trim(), by: 'you' });
    return json(item(entry));
  });
  router.delete(BRAIN_ROUTES.description, (ctx) => {
    const entry = find(ctx.params['id']);
    if (!entry) return err(404, 'not_found', 'No such result in your Library');
    Object.assign(entry.w, { description: '', by: 'you' });
    return json(item(entry));
  });
  router.post(BRAIN_ROUTES.keepTag, (ctx) => {
    const entry = find(ctx.params['id']);
    const tag = ctx.params['tag'] ?? '';
    if (!entry) return err(404, 'not_found', 'No such result in your Library');
    if (!item(entry).auto_tags.includes(tag)) return err(404, 'not_found', 'This result has no such suggested tag');
    mockLibrary.addTag(entry.row.id, tag);
    entry.w.removed.add(tag);
    return json(item(find(entry.row.id) ?? entry));
  });
  router.delete(BRAIN_ROUTES.tag, (ctx) => {
    const entry = find(ctx.params['id']);
    if (!entry) return err(404, 'not_found', 'No such result in your Library');
    entry.w.removed.add(ctx.params['tag'] ?? '');
    return json(item(entry));
  });
  router.get(BRAIN_ROUTES.item, (ctx) => {
    const entry = find(ctx.params['id']);
    return entry ? json(item(entry)) : err(404, 'not_found', 'No such result in your Library');
  });
}
