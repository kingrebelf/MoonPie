/**
 * Mock of Taste Test (`/v1/taste/*`, apps/server/src/generators/taste.ts): blind rounds between pretend chat models
 * and the voice, sound and song engines, votes with the real rating maths (`applyTasteVote` of @moonpie/shared), a
 * board with example votes, and re-tasting. Answers arrive one by one over a few seconds so the waiting states show.
 */
import {
  TASTE_KINDS, TASTE_ROUTES, TASTE_START_RATING, applyTasteVote, classifyTasteTask, tasteConfidence, tasteLabel, tasteMargin, tasteTask, tasteTasksOf,
  type TasteAnswer, type TasteBoard, type TasteContestant, type TasteKind, type TasteLeaderboard, type TasteRound, type TasteStanding,
} from '@moonpie/shared';
import { synthWav } from './media';
import { makeRng } from './rng';
import { binary, err, json } from './router';
import type { MockFlags, Router } from './router';
import { LLM_DEFS } from './routes-llm';

/** The chat models of the mock's roster: the two the mock chat serves, and four more that only tastings know. */
const CHAT: TasteContestant[] = [
  ...LLM_DEFS.map((d) => ({ id: d.id, kind: 'chat' as const, label: d.label, loaded: true, night_only: false, base: null, note: null })),
  { id: 'deepseek-v4.1-flash', kind: 'chat', label: 'DeepSeek V4.1 Flash', loaded: false, night_only: true, base: null, note: 'Joins only the nightly re-tastings: loading it evicts the other models.' },
  { id: 'inkling-2-mini', kind: 'chat', label: 'Inkling 2 Mini', loaded: true, night_only: false, base: null, note: null },
  { id: 'gemma-4-e4b', kind: 'chat', label: 'Gemma 4 E4B', loaded: false, night_only: false, base: null, note: null },
  { id: 'qwen3.8-27b-my-lora', kind: 'chat', label: '27B + my LoRA', loaded: true, night_only: false, base: 'qwen3.8-27b', note: null },
];
const ENGINES: Record<Exclude<TasteKind, 'chat'>, TasteContestant[]> = {
  speech: [
    { id: 'kokoro', kind: 'speech', label: 'Kokoro', loaded: true, night_only: false, base: null, note: null },
    { id: 'chatterbox', kind: 'speech', label: 'Chatterbox', loaded: true, night_only: false, base: null, note: null },
    { id: 'cosyvoice', kind: 'speech', label: 'CosyVoice 3', loaded: false, night_only: false, base: null, note: null },
  ],
  sound: [
    { id: 'moss', kind: 'sound', label: 'MOSS-SoundEffect v2.0', loaded: true, night_only: false, base: null, note: null },
    { id: 'sa3', kind: 'sound', label: 'Stable Audio 3 Small SFX', loaded: false, night_only: false, base: null, note: null },
  ],
  music: [
    { id: 'ace', kind: 'music', label: 'ACE-Step 1.5 XL', loaded: false, night_only: false, base: null, note: null },
    { id: 'levo', kind: 'music', label: 'LeVo 2', loaded: false, night_only: false, base: null, note: 'Non-commercial licence' },
  ],
};
const roster = (kind: TasteKind): TasteContestant[] => (kind === 'chat' ? CHAT : ENGINES[kind]);

/** Four voices per task, so every contestant of a round says something of its own. */
const ANSWERS: Record<string, string[]> = {
  stories: [
    'The lighthouse had been dark for forty years, which is why the keeper\'s daughter noticed when it blinked. Twice. Then it spelled her name.',
    'Nobody told the new tenants about the third bedroom. There was no need. The house only showed it to people it liked.',
    'It was a dark and stormy night in the old mansion. Suddenly a ghost appeared. Everyone was very scared.',
    'The baby monitor crackled at 3 a.m. with a lullaby in a voice that was almost hers. She was already in the nursery, and she was not singing.',
  ],
  coding: [
    'Use a set to remember what you have seen:\n\n```python\ndef dedupe(items):\n    seen = set()\n    return [x for x in items if not (x in seen or seen.add(x))]\n```\n\nIt keeps the first of each and the original order, in one pass.',
    '```python\ndef dedupe(items):\n    return list(dict.fromkeys(items))\n```\n\nDictionaries keep insertion order (Python 3.7+), so this is the shortest correct answer.',
    'You can do `list(set(items))`. Note that this does not keep the order of the list.',
    'Here is a function:\n\n```python\ndef dedupe(items):\n    out = []\n    for x in items:\n        if x not in out:\n            out.append(x)\n    return out\n```\n\nSimple, but slow on long lists because `x not in out` scans the list every time.',
  ],
  explain: [
    'Tides are the sea being pulled into two bulges by the Moon (and a little by the Sun). The Earth turns under those bulges, so most coasts get two high tides a day.',
    'Because the Moon\'s gravity is stronger on the near side of the Earth than the far side, the ocean is stretched along the Earth-Moon line. Spring tides come when the Sun lines up with it; neap tides when it pulls across.',
    'The Moon pulls the water. That makes tides.',
    'Think of the ocean as a loose coat on the Earth. The Moon tugs the coat towards it on one side, and on the far side the Earth is tugged away from the coat. You stand on the Earth as it spins through both lumps.',
  ],
  reasoning: [
    'Three. Take the worst case: the first two socks differ. The third must match one of them.',
    'With two colours, drawing three socks guarantees a pair by the pigeonhole principle: three items cannot go into two colours without a repeat.',
    'You need to draw two socks.',
    'Call the colours black and white. After two draws you may hold one of each; any third sock is black or white, so it completes a pair. The answer is 3, whatever the number of socks in the drawer.',
  ],
  writing: [
    'Hi Sam, thanks for sending this over. Friday will not work for us; could we do Tuesday at 10 instead? Happy to move things if that is awkward.',
    'Dear Sam, I regret to inform you that the proposed date is not suitable. Kindly advise of your availability on Tuesday. Regards.',
    'Sam - Friday is out. Tuesday 10?',
    'Hello Sam, I hope you are well. I wanted to reach out regarding the meeting. Unfortunately Friday is difficult for the team. Would Tuesday at 10 be possible? Thank you so much for your flexibility and understanding.',
  ],
  general: [
    'Leftover rice, an egg and whatever is green in the fridge: fried rice in ten minutes. Hot pan, cold rice, egg last.',
    'A toasted cheese sandwich with a spoon of anything pickled inside. It sounds too simple and it is exactly right.',
    'You could order a pizza.',
    'Pasta with garlic, oil and chilli. Start the water first; everything else is done by the time it boils.',
  ],
};

interface Stored {
  key: string;
  label: string;
  /** Epoch ms at which the answer arrives. */
  at: number;
  fail: boolean;
  text: string | null;
  seed: number;
  seconds: number;
  tps: number | null;
  delta: number | null;
  rating: number | null;
  kept: boolean;
}
interface Round {
  id: string;
  kind: TasteKind;
  task: string;
  prompt: string;
  origin: 'you' | 'retaste';
  contestants: Stored[];
  pick: string | null;
  created: number;
  voted: number | null;
}

export function registerTaste(router: Router, flags: MockFlags): void {
  const rng = makeRng('moonpie-taste');
  const rounds = new Map<string, Round>();
  /** task -> contestant -> standing */
  const ratings = new Map<string, Map<string, TasteStanding>>();
  const votes = new Map<string, number>();
  let seq = 0;
  const shuffle = <T>(items: T[]): T[] => {
    for (let i = items.length - 1; i > 0; i -= 1) {
      const j = rng.int(0, i);
      [items[i], items[j]] = [items[j] as T, items[i] as T];
    }
    return items;
  };

  const now = (): number => Date.now();
  const answerState = (c: Stored): TasteAnswer['state'] => (now() < c.at ? 'running' : c.fail ? 'failed' : 'done');
  const stateOf = (r: Round): TasteRound['state'] => {
    if (r.pick) return 'voted';
    const states = r.contestants.map(answerState);
    if (states.includes('running')) return 'running';
    return states.filter((s) => s === 'done').length >= 2 ? 'ready' : 'failed';
  };
  const view = (r: Round): TasteRound => {
    const voted = r.pick !== null;
    return {
      id: r.id, object: 'taste.round', kind: r.kind, task: r.task, prompt: r.prompt, state: stateOf(r), origin: r.origin, pick: r.pick, created_at: r.created / 1000, voted_at: r.voted === null ? null : r.voted / 1000,
      answers: r.contestants.map((c, i) => {
        const state = answerState(c);
        return {
          label: tasteLabel(i), state,
          text: state === 'done' ? c.text : null,
          media: state === 'done' && r.kind !== 'chat' ? TASTE_ROUTES.media.replace(':id', r.id).replace(':label', tasteLabel(i)) : null,
          error: state === 'failed' ? (voted ? 'the model did not answer: it ran out of memory while loading' : 'This contestant could not answer.') : null,
          contestant: voted ? c.key : null, contestant_label: voted ? c.label : null, seconds: voted ? c.seconds : null, tokens_per_s: voted ? c.tps : null,
          delta: voted ? c.delta : null, rating: voted ? c.rating : null, kept_job_id: voted && c.kept ? `tts_mock${r.id.slice(4, 12)}${i}` : null,
        };
      }),
    };
  };
  const standings = (task: string): Record<string, TasteStanding> => Object.fromEntries(ratings.get(task) ?? []);
  const record = (task: string, keys: string[], winner: string | null): Record<string, TasteStanding> => {
    const after = applyTasteVote(standings(task), keys, winner);
    const board = ratings.get(task) ?? new Map<string, TasteStanding>();
    for (const [key, standing] of Object.entries(after)) board.set(key, standing);
    ratings.set(task, board);
    votes.set(task, (votes.get(task) ?? 0) + 1);
    return after;
  };

  const make = (kind: TasteKind, prompt: string, task: string, chosen: TasteContestant[], origin: 'you' | 'retaste', instant = false): Round => {
    seq += 1;
    const order = shuffle([...chosen]);
    const lines = shuffle([...(ANSWERS[task] ?? (ANSWERS['general'] as string[]))]);
    const start = now();
    const r: Round = {
      id: `tst_mock${String(seq).padStart(4, '0')}${rng.id(8)}`, kind, task, prompt, origin, pick: null, created: start, voted: null,
      contestants: order.map((c, i) => {
        const wait = instant ? 0 : (c.loaded ? rng.range(1.2, 3.2) : rng.range(4, 7)) * (kind === 'music' ? 2 : 1);
        return {
          key: c.id, label: c.label, at: start + wait * 1000, fail: false, text: kind === 'chat' ? (lines[i % lines.length] as string) : null, seed: rng.int(1, 1_000_000),
          seconds: Math.round(wait * 10) / 10, tps: kind === 'chat' ? Math.round(rng.range(24, 96)) : null, delta: null, rating: null, kept: false,
        };
      }),
    };
    rounds.set(r.id, r);
    return r;
  };

  // ---- example history: the boards of somebody who has been tasting for a while ------------------------------------
  if (!flags.empty) {
    const play = (task: string, a: string, b: string, winner: string | null, times: number): void => {
      for (let i = 0; i < times; i += 1) record(task, [a, b], winner);
    };
    play('stories', 'qwen3.8-27b', 'gemma-4-e4b', 'qwen3.8-27b', 9);
    play('stories', 'deepseek-v4.1-flash', 'inkling-2-mini', 'deepseek-v4.1-flash', 7);
    play('stories', 'qwen3.8-27b', 'deepseek-v4.1-flash', 'qwen3.8-27b', 5);
    play('stories', 'deepseek-v4.1-flash', 'qwen3.8-27b', 'deepseek-v4.1-flash', 4);
    play('stories', 'inkling-2-mini', 'gemma-4-e4b', 'inkling-2-mini', 6);
    play('stories', 'qwen3.8-27b-my-lora', 'inkling-2-mini', null, 3);
    play('stories', 'qwen3.8-27b', 'qwen3.8-27b-my-lora', 'qwen3.8-27b', 4);
    play('stories', 'gemma-4-e4b', 'qwen3.8-27b-my-lora', 'qwen3.8-27b-my-lora', 3);
    play('coding', 'deepseek-v4.1-flash', 'qwen3.8-27b', 'deepseek-v4.1-flash', 8);
    play('coding', 'qwen3.8-27b', 'inkling-2-mini', 'qwen3.8-27b', 6);
    play('coding', 'inkling-2-mini', 'gemma-4-e4b', 'inkling-2-mini', 2);
    play('voice', 'kokoro', 'chatterbox', 'chatterbox', 5);
    play('voice', 'kokoro', 'cosyvoice', 'kokoro', 3);
    play('voice', 'chatterbox', 'cosyvoice', 'chatterbox', 2);
    play('explain', 'qwen3.8-27b', 'gemma-4-e4b', 'qwen3.8-27b', 2);
    // One replay waiting for a vote, as a nightly re-tasting leaves it.
    const waiting = make('chat', 'Write a function that removes duplicates from a list but keeps the order', 'coding', [CHAT[5] as TasteContestant, CHAT[0] as TasteContestant], 'retaste', true);
    waiting.created -= 6 * 3_600_000;
  }

  const kindOf = (value: string | null): TasteKind | null => ((TASTE_KINDS as readonly string[]).includes(value ?? 'chat') ? ((value ?? 'chat') as TasteKind) : null);
  const find = (id: string | undefined): Round | null => rounds.get(id ?? '') ?? null;
  const invalid = (message: string, param?: string): Response => err(422, 'invalid_request', message, undefined, param);

  router.get(TASTE_ROUTES.contestants, (ctx) => {
    const kind = kindOf(ctx.query.get('kind'));
    if (!kind) return invalid(`kind must be one of ${TASTE_KINDS.join(', ')}`, 'kind');
    return json({ kind, enabled: true, max_contestants: 3, contestants: flags.empty && kind === 'chat' ? CHAT.slice(0, 1) : roster(kind) });
  });

  router.post(TASTE_ROUTES.rounds, (ctx) => {
    const kind = kindOf(typeof ctx.body['kind'] === 'string' ? ctx.body['kind'] : null);
    if (!kind) return invalid(`kind must be one of ${TASTE_KINDS.join(', ')}`, 'kind');
    const prompt = typeof ctx.body['prompt'] === 'string' ? ctx.body['prompt'].trim() : '';
    if (prompt.length < 2) return invalid('prompt is required: what every contestant is asked', 'prompt');
    let task = classifyTasteTask(kind, prompt);
    if (typeof ctx.body['task'] === 'string') {
      const named = tasteTask(ctx.body['task']);
      if (!named || named.kind !== kind) return invalid(`task must be one of ${tasteTasksOf(kind).map((t) => t.id).join(', ')}`, 'task');
      task = named.id;
    }
    const available = roster(kind);
    let chosen: TasteContestant[];
    if (Array.isArray(ctx.body['contestants'])) {
      const ids = [...new Set(ctx.body['contestants'] as string[])];
      if (ids.length < 2 || ids.length > 3) return invalid('Choose 2 to 3 different contestants', 'contestants');
      const found = ids.map((id) => available.find((c) => c.id === id));
      const missing = ids.find((_, i) => !found[i]);
      if (missing) return invalid(`"${missing}" cannot take part: it is not installed, not allowed for your account, or not a ${kind} contestant`, 'contestants');
      const night = found.find((c) => c?.night_only);
      if (night) return invalid(`${night.label} joins only the nightly re-tastings on this server (loading it evicts the other models)`, 'contestants');
      chosen = found as TasteContestant[];
    } else {
      const board = ratings.get(task);
      chosen = available.filter((c) => !c.night_only).map((c) => ({ c, loaded: c.loaded ? 0 : 1, rounds: board?.get(c.id)?.rounds ?? 0, dice: rng.next() })).sort((a, b) => a.loaded - b.loaded || a.rounds - b.rounds || a.dice - b.dice).slice(0, 3).map((e) => e.c);
    }
    if (chosen.length < 2) return err(409, 'conflict', 'A tasting needs at least two chat models your account may use. Add one in Models.');
    const made = make(kind, prompt, task, chosen, 'you');
    return json(view(made), 202, { Location: TASTE_ROUTES.round.replace(':id', made.id) });
  });

  router.get(TASTE_ROUTES.rounds, (ctx) => {
    const state = ctx.query.get('state');
    const limit = Math.max(1, Math.min(100, Number(ctx.query.get('limit') ?? 30) || 30));
    const all = [...rounds.values()].sort((a, b) => b.created - a.created).map(view);
    const rows = all.filter((r) => (state === 'waiting' ? r.state === 'running' || r.state === 'ready' : state === 'voted' ? r.state === 'voted' : true)).slice(0, limit);
    return json({ rounds: rows, waiting: all.filter((r) => r.state === 'ready').length });
  });

  router.get(TASTE_ROUTES.leaderboard, () => {
    const boards: TasteBoard[] = [];
    for (const [taskId, board] of ratings) {
      const task = tasteTask(taskId);
      if (!task) continue;
      const labels = new Map(roster(task.kind).map((c) => [c.id, c.label]));
      boards.push({
        task: task.id, kind: task.kind, label: task.label, votes: votes.get(task.id) ?? 0,
        rows: [...board.entries()].map(([contestant, s]) => ({ contestant, label: labels.get(contestant) ?? contestant, ...s, rating: Math.round(s.rating), margin: tasteMargin(s.rounds), confidence: tasteConfidence(s.rounds) })).sort((a, b) => b.rating - a.rating),
      });
    }
    boards.sort((a, b) => b.votes - a.votes || a.label.localeCompare(b.label));
    const body: TasteLeaderboard = { boards, votes: [...votes.values()].reduce((sum, n) => sum + n, 0), waiting: [...rounds.values()].filter((r) => stateOf(r) === 'ready').length };
    return json(body);
  });

  router.post(TASTE_ROUTES.retaste, (ctx) => {
    const model = typeof ctx.body['model'] === 'string' ? ctx.body['model'] : '';
    const target = CHAT.find((c) => c.id === model);
    if (!target) return invalid(`"${model}" is not a chat model your account may use`, 'model');
    const saved = [...rounds.values()].filter((r) => r.kind === 'chat' && r.pick !== null);
    const prompts = saved.length ? saved.map((r) => ({ prompt: r.prompt, task: r.task })) : [
      { prompt: 'Open a ghost story in three sentences', task: 'stories' },
      { prompt: 'Write a function that removes duplicates from a list but keeps the order', task: 'coding' },
      { prompt: 'Explain what a tide is to a ten-year-old', task: 'explain' },
    ];
    const made: TasteRound[] = [];
    for (const { prompt, task } of prompts.slice(0, 6)) {
      if ([...rounds.values()].some((r) => r.prompt === prompt && r.pick === null && r.contestants.some((c) => c.key === target.id))) continue;
      const best = [...(ratings.get(task)?.entries() ?? [])].sort((a, b) => b[1].rating - a[1].rating).map(([id]) => CHAT.find((c) => c.id === id)).find((c) => c && c.id !== target.id && !c.night_only);
      const rival = (target.base ? CHAT.find((c) => c.id === target.base) : undefined) ?? best ?? (CHAT.find((c) => c.id !== target.id && !c.night_only) as TasteContestant);
      made.push(view(make('chat', prompt, task, [target, rival], 'retaste')));
    }
    return json({ rounds: made }, 202);
  });

  router.get(TASTE_ROUTES.round, (ctx) => {
    const r = find(ctx.params['id']);
    return r ? json(view(r)) : err(404, 'not_found', 'Unknown tasting round');
  });
  router.delete(TASTE_ROUTES.round, (ctx) => {
    const r = find(ctx.params['id']);
    if (!r) return err(404, 'not_found', 'Unknown tasting round');
    rounds.delete(r.id);
    return json({ id: r.id, object: 'taste.round', deleted: true });
  });

  router.post(TASTE_ROUTES.vote, (ctx) => {
    const r = find(ctx.params['id']);
    if (!r) return err(404, 'not_found', 'Unknown tasting round');
    if (r.pick) return err(409, 'conflict', 'You have voted on this round already');
    const done = r.contestants.filter((c) => answerState(c) === 'done');
    if (done.length < 2) return err(409, 'conflict', 'Wait for at least two answers before you vote');
    const pick = typeof ctx.body['pick'] === 'string' ? ctx.body['pick'].trim() : '';
    let winner: string | null = null;
    if (pick.toLowerCase() !== 'tie') {
      const picked = r.contestants[pick.length === 1 ? pick.toUpperCase().charCodeAt(0) - 65 : -1];
      if (!picked || answerState(picked) !== 'done') return invalid('pick must be the letter of an answer that arrived, or "tie"', 'pick');
      winner = picked.key;
    }
    if (typeof ctx.body['task'] === 'string') {
      const named = tasteTask(ctx.body['task']);
      if (!named || named.kind !== r.kind) return invalid(`task must be one of ${tasteTasksOf(r.kind).map((t) => t.id).join(', ')}`, 'task');
      r.task = named.id;
    }
    // Answers still on their way are out of this round.
    for (const c of r.contestants) if (answerState(c) === 'running') { c.fail = true; c.at = now(); }
    const before = standings(r.task);
    const after = record(r.task, done.map((c) => c.key), winner);
    for (const c of done) {
      const next = after[c.key] as TasteStanding;
      c.delta = Math.round((next.rating - (before[c.key]?.rating ?? TASTE_START_RATING)) * 10) / 10;
      c.rating = next.rating;
    }
    r.pick = winner === null ? 'tie' : pick.toUpperCase();
    r.voted = now();
    return json(view(r));
  });

  router.post(TASTE_ROUTES.keep, (ctx) => {
    const r = find(ctx.params['id']);
    if (!r) return err(404, 'not_found', 'Unknown tasting round');
    if (!r.pick) return err(409, 'conflict', 'Vote first: keeping an answer shows who made it');
    const label = typeof ctx.body['label'] === 'string' ? ctx.body['label'].toUpperCase() : '';
    const c = r.contestants[label.length === 1 ? label.charCodeAt(0) - 65 : -1];
    if (!c || r.kind === 'chat' || c.fail) return invalid('label must be the letter of an answer with audio', 'label');
    c.kept = true;
    return json(view(r));
  });

  router.get(TASTE_ROUTES.media, (ctx) => {
    const r = find(ctx.params['id']);
    const label = (ctx.params['label'] ?? '').toUpperCase();
    const c = r?.contestants[label.length === 1 ? label.charCodeAt(0) - 65 : -1];
    if (!r || !c || r.kind === 'chat' || answerState(c) !== 'done') return err(404, 'not_found', 'This answer has no audio (yet)');
    const wav = synthWav(c.seed, r.kind === 'speech' ? Math.max(1.5, Math.min(8, r.prompt.length / 14)) : r.kind === 'sound' ? 4 : 10, r.kind === 'speech' ? 'speech' : 'sfx');
    return binary(wav.bytes, 'audio/wav', { 'Cache-Control': 'private, no-store' });
  });
}
