import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TasteLeaderboard, TasteRound } from '@moonpie/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cleanAnswer, roundStateOf } from '../../src/generators/taste.js';
import { waitFor } from '../helpers.js';
import { startGenServer, type GenServer } from './helpers.js';

/**
 * Taste Test (docs/TASTE-TEST.md): blind rounds between chat models (a stand-in language model that answers by the
 * model it is asked as) and between voice engines (the fake voice worker), votes, ratings, the board and re-tasting.
 */
describe('taste test: pure parts', () => {
  it('reads the state of a round from its answers', () => {
    expect(roundStateOf([{ state: 'done' }, { state: 'running' }])).toBe('running');
    expect(roundStateOf([{ state: 'done' }, { state: 'done' }, { state: 'failed' }])).toBe('ready');
    expect(roundStateOf([{ state: 'done' }, { state: 'failed' }])).toBe('failed');
  });

  it('shows an answer without its reasoning', () => {
    expect(cleanAnswer('<think>hm</think>  The lighthouse blinked. ')).toBe('The lighthouse blinked.');
    expect(cleanAnswer('still thinking</think>Done.')).toBe('Done.');
    expect(cleanAnswer(42)).toBe('');
  });
});

describe('taste test: rounds, votes and the board', () => {
  let server: GenServer;
  let llm: Server;
  let key: string;
  let other: string;
  let soundOnly: string;
  const asked: { model: string; prompt: string; max_tokens: number }[] = [];

  const call = (path: string, options: { method?: string; body?: unknown; key?: string } = {}) => server.call(path, { key: options.key ?? key, ...(options.method ? { method: options.method } : {}), ...(options.body !== undefined ? { body: options.body } : {}) });
  const round = async (id: string, as = key): Promise<TasteRound> => (await call(`/v1/taste/rounds/${id}`, { key: as })).json as TasteRound;
  const settled = async (id: string): Promise<TasteRound> => {
    await waitFor(async () => (await round(id)).state !== 'running', 15_000, 'the round to be answered');
    return round(id);
  };
  const start = async (body: Record<string, unknown>): Promise<TasteRound> => {
    const made = await call('/v1/taste/rounds', { method: 'POST', body });
    expect(made.status, made.text).toBe(202);
    return made.json as TasteRound;
  };
  /** The key of the contestant behind each letter, read from the database (the API hides it before the vote). */
  const behind = (id: string): string[] => (JSON.parse(server.app.ctx.db.get<{ contestants: string }>('SELECT contestants FROM taste_rounds WHERE id = ?', id)!.contestants) as { key: string }[]).map((c) => c.key);

  beforeAll(async () => {
    // One upstream plays every chat model: it answers with the name it was asked as, so a test can tell who said what.
    llm = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk: Buffer) => { raw += chunk.toString(); });
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { model?: string; max_tokens?: number; messages?: { content: string }[] };
        const model = body.model ?? '';
        asked.push({ model, prompt: body.messages?.[0]?.content ?? '', max_tokens: body.max_tokens ?? 0 });
        if (model === 'up-broken') {
          res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'boom' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          model, choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: `<think>plan</think>Answer from ${model}.` } }],
          usage: { prompt_tokens: 10, completion_tokens: 40, total_tokens: 50 },
        }));
      });
    });
    await new Promise<void>((resolve) => llm.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(llm.address() as AddressInfo).port}`;
    const model = (id: string, label: string) => ({ id, label, type: 'external' as const, url, slots: 4, upstream_model: `up-${id}` });
    server = await startGenServer({
      llm: { llm: [model('alpha', 'Alpha 27B'), model('beta', 'Beta Flash'), model('gamma', 'Gamma Mini'), model('broken', 'Broken One'), model('giant', 'Giant 100B')], default_llm: 'alpha' },
      generators: { taste_test: { max_contestants: 4, night_only_models: ['giant'], max_tokens: 123 } },
      workerPortBase: 9660,
    });
    key = server.createKey({ name: 'taster', scopes: ['llm', 'voice', 'sound', 'images'] }).key;
    other = server.createKey({ name: 'other', scopes: ['llm'] }).key;
    soundOnly = server.createKey({ name: 'sound', scopes: ['sound'] }).key;
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    llm?.close();
  });

  it('lists who can take part, and keeps a night-only model out of live rounds', async () => {
    const chat = (await call('/v1/taste/contestants')).json as { contestants: { id: string; night_only: boolean; label: string }[]; max_contestants: number };
    expect(chat.max_contestants).toBe(4);
    expect(chat.contestants.map((c) => c.id).sort()).toEqual(['alpha', 'beta', 'broken', 'gamma', 'giant']);
    expect(chat.contestants.find((c) => c.id === 'giant')).toMatchObject({ night_only: true, label: 'Giant 100B' });
    const speech = (await call('/v1/taste/contestants?kind=speech')).json as { contestants: { id: string }[] };
    expect(speech.contestants.map((c) => c.id)).toEqual(expect.arrayContaining(['kokoro', 'chatterbox']));
    // A key without the scope of a kind sees no contestants for it, and cannot start such a round.
    expect(((await call('/v1/taste/contestants', { key: soundOnly })).json as { contestants: unknown[] }).contestants).toEqual([]);
    expect((await call('/v1/taste/rounds', { method: 'POST', key: soundOnly, body: { prompt: 'Tell me a story' } })).status).toBe(403);
    const refused = await call('/v1/taste/rounds', { method: 'POST', body: { prompt: 'Tell me a story', contestants: ['alpha', 'giant'] } });
    expect(refused.status).toBe(422);
    expect(refused.text).toContain('nightly');
  });

  it('answers blind, then a vote turns the names over and moves the ratings', async () => {
    asked.length = 0;
    const made = await start({ prompt: 'Open a ghost story in three sentences', contestants: ['alpha', 'beta', 'gamma'] });
    expect(made).toMatchObject({ object: 'taste.round', kind: 'chat', task: 'stories', origin: 'you', pick: null });
    const ready = await settled(made.id);
    expect(ready.state).toBe('ready');
    expect(ready.answers.map((a) => a.label)).toEqual(['A', 'B', 'C']);
    for (const answer of ready.answers) {
      expect(answer).toMatchObject({ state: 'done', contestant: null, contestant_label: null, tokens_per_s: null, seconds: null, delta: null });
      expect(answer.text).toMatch(/^Answer from up-/);
    }
    // Every contestant got the same prompt and the same answer cap.
    expect(asked.map((a) => a.prompt)).toEqual(Array(3).fill('Open a ghost story in three sentences'));
    expect(asked.every((a) => a.max_tokens === 123)).toBe(true);
    // Nothing in the list names a contestant either.
    const listed = (await call('/v1/taste/rounds?state=waiting')).json as { rounds: TasteRound[]; waiting: number };
    expect(listed.waiting).toBe(1);
    expect(JSON.stringify(listed).includes('Alpha 27B')).toBe(false);

    const order = behind(made.id);
    expect((await call(`/v1/taste/rounds/${made.id}/vote`, { method: 'POST', body: { pick: 'Z' } })).status).toBe(422);
    const voted = (await call(`/v1/taste/rounds/${made.id}/vote`, { method: 'POST', body: { pick: 'b' } })).json as TasteRound;
    expect(voted).toMatchObject({ state: 'voted', pick: 'B' });
    expect(voted.answers.map((a) => a.contestant)).toEqual(order);
    const winner = voted.answers[1]!;
    expect(winner.delta).toBeGreaterThan(0);
    expect(winner.rating).toBeGreaterThan(1000);
    expect(winner.contestant_label).toMatch(/Alpha 27B|Beta Flash|Gamma Mini/);
    expect(winner.seconds).not.toBeNull();
    for (const loser of [voted.answers[0]!, voted.answers[2]!]) expect(loser.delta).toBeLessThan(0);
    // The points the winner gained are the points the others lost.
    expect(Math.abs(voted.answers.reduce((sum, a) => sum + (a.delta ?? 0), 0))).toBeLessThan(0.3);
    expect((await call(`/v1/taste/rounds/${made.id}/vote`, { method: 'POST', body: { pick: 'A' } })).status).toBe(409);

    const board = (await call('/v1/taste/leaderboard')).json as TasteLeaderboard;
    expect(board.votes).toBe(1);
    const stories = board.boards.find((b) => b.task === 'stories')!;
    expect(stories).toMatchObject({ kind: 'chat', label: 'Stories', votes: 1 });
    expect(stories.rows[0]).toMatchObject({ contestant: order[1], wins: 1, rounds: 1, confidence: 'too few votes' });
    expect(stories.rows[0]!.margin).toBeGreaterThan(100);
    expect(stories.rows).toHaveLength(3);
  });

  it('keeps rounds and boards to their owner', async () => {
    const made = await start({ prompt: 'Explain what a tide is', contestants: ['alpha', 'beta'] });
    await settled(made.id);
    expect((await call(`/v1/taste/rounds/${made.id}`, { key: other })).status).toBe(404);
    expect((await call(`/v1/taste/rounds/${made.id}/vote`, { method: 'POST', key: other, body: { pick: 'A' } })).status).toBe(404);
    expect(((await call('/v1/taste/leaderboard', { key: other })).json as TasteLeaderboard).boards).toEqual([]);
    // A tie moves equal ratings nowhere and still counts as a round; the task can be corrected with the vote.
    const tied = (await call(`/v1/taste/rounds/${made.id}/vote`, { method: 'POST', body: { pick: 'tie', task: 'reasoning' } })).json as TasteRound;
    expect(tied).toMatchObject({ state: 'voted', pick: 'tie', task: 'reasoning' });
    expect(tied.answers.map((a) => a.delta)).toEqual([0, 0]);
    const board = (await call('/v1/taste/leaderboard')).json as TasteLeaderboard;
    expect(board.boards.find((b) => b.task === 'reasoning')!.rows.every((row) => row.ties === 1)).toBe(true);
    expect((await call(`/v1/taste/rounds/${made.id}`, { method: 'DELETE' })).status).toBe(200);
    expect((await call(`/v1/taste/rounds/${made.id}`)).status).toBe(404);
  });

  it('goes on without a contestant that fails, and does not say which one before the vote', async () => {
    const made = await start({ prompt: 'Write a python function that reverses a list', contestants: ['alpha', 'broken', 'beta'] });
    expect(made.task).toBe('coding');
    const ready = await settled(made.id);
    expect(ready.state).toBe('ready');
    const failed = ready.answers[behind(made.id).indexOf('broken')]!;
    expect(failed).toMatchObject({ state: 'failed', text: null, error: 'This contestant could not answer.' });
    expect((await call(`/v1/taste/rounds/${made.id}/vote`, { method: 'POST', body: { pick: failed.label } })).status).toBe(422);
    const pick = ready.answers.find((a) => a.state === 'done')!.label;
    const voted = (await call(`/v1/taste/rounds/${made.id}/vote`, { method: 'POST', body: { pick } })).json as TasteRound;
    expect(voted.answers.find((a) => a.contestant === 'broken')).toMatchObject({ state: 'failed', delta: null });
    const coding = ((await call('/v1/taste/leaderboard')).json as TasteLeaderboard).boards.find((b) => b.task === 'coding')!;
    expect(coding.rows.map((row) => row.contestant).sort()).toEqual(['alpha', 'beta']);
  });

  it('picks the contestants itself when none are named, and checks the request', async () => {
    const made = await start({ prompt: 'What is the difference between weather and climate?' });
    expect(made.task).toBe('explain');
    expect(made.answers).toHaveLength(4);
    expect(behind(made.id)).not.toContain('giant');
    await settled(made.id);
    expect((await call('/v1/taste/rounds', { method: 'POST', body: { prompt: '' } })).status).toBe(422);
    expect((await call('/v1/taste/rounds', { method: 'POST', body: { prompt: 'hello there', contestants: ['alpha'] } })).status).toBe(422);
    expect((await call('/v1/taste/rounds', { method: 'POST', body: { prompt: 'hello there', contestants: ['alpha', 'nope'] } })).status).toBe(422);
    expect((await call('/v1/taste/rounds', { method: 'POST', body: { prompt: 'hello there', kind: 'video' } })).status).toBe(422);
    expect((await call('/v1/taste/rounds', { method: 'POST', body: { prompt: 'hello there', task: 'voice', contestants: ['alpha', 'beta'] } })).status).toBe(422);
    const incognito = await server.call('/v1/taste/rounds', { key, method: 'POST', headers: { 'x-moonpie-incognito': 'sess-1234567890abcdef' }, body: { prompt: 'hello there' } });
    expect(incognito.status).toBe(422);
    await call(`/v1/taste/rounds/${made.id}`, { method: 'DELETE' });
  });

  it('replays saved prompts for a model, one contestant at a time, the night-only one last', async () => {
    // Voted prompts so far: the ghost story (stories) and the python function (coding).
    asked.length = 0;
    const replay = await call('/v1/taste/retaste', { method: 'POST', body: { model: 'giant' } });
    expect(replay.status, replay.text).toBe(202);
    const rounds = (replay.json as { rounds: TasteRound[] }).rounds;
    expect(rounds.map((r) => r.prompt).sort()).toEqual(['Open a ghost story in three sentences', 'Write a python function that reverses a list']);
    for (const made of rounds) {
      expect(made.origin).toBe('retaste');
      const ready = await settled(made.id);
      expect(ready.state).toBe('ready');
      const keys = behind(made.id);
      expect(keys).toContain('giant');
      expect(keys.length).toBeGreaterThanOrEqual(2);
      // The rival is one this account rated on that task already.
      expect(keys.filter((k) => k !== 'giant').every((k) => ['alpha', 'beta', 'gamma'].includes(k))).toBe(true);
    }
    // In each round the model that evicts the others was asked after the rest.
    const story = asked.filter((a) => a.prompt.startsWith('Open a ghost'));
    expect(story[story.length - 1]!.model).toBe('up-giant');
    // The same replay again makes nothing new while those rounds wait for a vote.
    expect(((await call('/v1/taste/retaste', { method: 'POST', body: { model: 'giant' } })).json as { rounds: unknown[] }).rounds).toEqual([]);
    expect((await call('/v1/taste/retaste', { method: 'POST', body: { model: 'nope' } })).status).toBe(422);
    expect((await call('/v1/taste/retaste', { method: 'POST', key: other, body: { model: 'alpha' } })).status).toBe(409);
    expect(((await call('/v1/taste/leaderboard')).json as TasteLeaderboard).waiting).toBe(2);
    for (const made of rounds) await call(`/v1/taste/rounds/${made.id}`, { method: 'DELETE' });
  });

  it('the nightly pass notes an account first, then replays only for models it has not tasted', async () => {
    const taste = server.generators.taste!;
    // First sight of the account: its models are noted, nothing is replayed.
    expect(taste.nightly()).toBe(0);
    expect(taste.nightly()).toBe(0);
    // A model "added" since: forget that this account has seen it.
    const owner = server.app.ctx.db.get<{ owner: string }>("SELECT owner FROM taste_rounds WHERE state = 'voted' LIMIT 1")!.owner;
    server.app.ctx.db.run("DELETE FROM taste_seen WHERE owner = ? AND contestant = 'chat:gamma'", owner);
    const made = taste.nightly();
    expect(made).toBe(2);
    const waiting = (await call('/v1/taste/rounds?state=waiting')).json as { rounds: TasteRound[] };
    expect(waiting.rounds.filter((r) => r.origin === 'retaste')).toHaveLength(2);
    for (const r of waiting.rounds) {
      await settled(r.id);
      expect(behind(r.id)).toContain('gamma');
      await call(`/v1/taste/rounds/${r.id}`, { method: 'DELETE' });
    }
    // The timer only fires in the hour set, once a day, and only when the nightly re-tasting is on.
    expect(taste.tick(new Date(2026, 11, 2, 3, 5))).toBe(0);
  });

  it('tastes voice engines: hidden jobs, audio without a name on it, and a kept answer joins the Library', async () => {
    const made = await start({ kind: 'speech', prompt: 'The kettle sang before anyone was awake.', contestants: ['kokoro', 'chatterbox'] });
    expect(made).toMatchObject({ kind: 'speech', task: 'voice' });
    const ready = await settled(made.id);
    expect(ready.state).toBe('ready');
    for (const answer of ready.answers) {
      expect(answer).toMatchObject({ state: 'done', text: null, contestant: null, media: `/v1/taste/rounds/${made.id}/media/${answer.label}` });
      const audio = await call(answer.media!);
      expect(audio.status).toBe(200);
      expect(audio.headers['content-type']).toBe('audio/mpeg');
      expect(audio.headers['content-disposition'] ?? '').not.toMatch(/kokoro|chatterbox/i);
    }
    expect((await call(`/v1/taste/rounds/${made.id}/media/A`, { key: other })).status).toBe(404);
    // While the round is blind its clips are not in the Library.
    const library = async (): Promise<{ id: string }[]> => ((await call('/v1/library?kind=voice')).json as { jobs: { id: string }[] }).jobs;
    expect(await library()).toEqual([]);
    expect((await call(`/v1/taste/rounds/${made.id}/keep`, { method: 'POST', body: { label: 'A' } })).status).toBe(409);
    const voted = (await call(`/v1/taste/rounds/${made.id}/vote`, { method: 'POST', body: { pick: 'A' } })).json as TasteRound;
    expect(voted.answers.map((a) => a.contestant).sort()).toEqual(['chatterbox', 'kokoro']);
    const kept = (await call(`/v1/taste/rounds/${made.id}/keep`, { method: 'POST', body: { label: 'A' } })).json as TasteRound;
    expect(kept.answers[0]!.kept_job_id).toMatch(/^[a-z0-9]{3}_/);
    expect((await library()).map((job) => job.id)).toEqual([kept.answers[0]!.kept_job_id]);
    const board = ((await call('/v1/taste/leaderboard')).json as TasteLeaderboard).boards.find((b) => b.task === 'voice')!;
    expect(board.rows[0]).toMatchObject({ contestant: voted.answers[0]!.contestant, wins: 1 });
    expect(board.rows[0]!.label).toMatch(/Kokoro|Chatterbox/);
    // Deleting the round takes the clip nobody kept with it, and leaves the kept one.
    const lost = (JSON.parse(server.app.ctx.db.get<{ contestants: string }>('SELECT contestants FROM taste_rounds WHERE id = ?', made.id)!.contestants) as { job_id: string }[])[1]!.job_id;
    await call(`/v1/taste/rounds/${made.id}`, { method: 'DELETE' });
    expect(server.generators.jobs!.get(lost)).toBeNull();
    expect(server.generators.jobs!.get(kept.answers[0]!.kept_job_id!)).not.toBeNull();
  }, 40_000);

  it('answers 503 when the feature is off', async () => {
    server.app.ctx.config.patch({ generators: { taste_test: { enabled: false } } });
    expect((await call('/v1/taste/rounds', { method: 'POST', body: { prompt: 'hello there' } })).status).toBe(503);
    expect(server.generators.taste!.nightly()).toBe(0);
    server.app.ctx.config.patch({ generators: { taste_test: { enabled: true } } });
  });
});
