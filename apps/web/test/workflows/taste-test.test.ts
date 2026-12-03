/**
 * Taste Test in the web app: the page's logic, and the mock server's rounds behaving like the real ones (names hidden
 * until the vote, ratings moved by the shared maths, re-tasting).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TASTE_START_RATING, applyTasteVote, classifyTasteTask, expectedScore, tasteConfidence, tasteMargin, type TasteContestant, type TasteLeaderboard, type TasteRound } from '@moonpie/shared';
import { routeNeed } from '../../src/api/mock';
import { canVote, deltaText, kindsFor, loraPairs, readLink, roundLine, startBlocked } from '../../src/pages/workflows/taste-test/logic';
import { harness } from '../contract/harness';

describe('taste test: ratings', () => {
  it('moves the winner up and the others down by the same total, less when the win was expected', () => {
    const after = applyTasteVote({}, ['a', 'b', 'c'], 'b');
    expect(after.b!.rating).toBeGreaterThan(TASTE_START_RATING);
    expect(after.a!.rating).toBeLessThan(TASTE_START_RATING);
    expect(after.a!.rating).toBe(after.c!.rating);
    expect(after.a!.rating + after.b!.rating + after.c!.rating).toBeCloseTo(3 * TASTE_START_RATING, 0);
    expect(after.b).toMatchObject({ rounds: 1, wins: 1, losses: 0 });
    expect(after.a).toMatchObject({ rounds: 1, wins: 0, losses: 1 });
    // A favourite gains little from beating an outsider; the outsider gains a lot from an upset.
    const standings = { strong: { rating: 1300, rounds: 30, wins: 25, ties: 0, losses: 5 }, weak: { rating: 900, rounds: 30, wins: 5, ties: 0, losses: 25 } };
    const expected = applyTasteVote(standings, ['strong', 'weak'], 'strong');
    const upset = applyTasteVote(standings, ['strong', 'weak'], 'weak');
    expect(expected.strong!.rating - 1300).toBeLessThan(4);
    expect(upset.weak!.rating - 900).toBeGreaterThan(25);
    expect(expectedScore(1300, 900)).toBeGreaterThan(0.9);
  });

  it('a tie between equals changes nothing but the count, and a winner not in the round changes nothing at all', () => {
    const tie = applyTasteVote({}, ['a', 'b'], null);
    expect(tie.a).toMatchObject({ rating: TASTE_START_RATING, rounds: 1, ties: 1 });
    expect(applyTasteVote({}, ['a', 'b'], 'zzz').a).toMatchObject({ rating: TASTE_START_RATING, rounds: 0 });
    expect(applyTasteVote({}, ['a'], 'a').a!.rounds).toBe(0);
  });

  it('says how unsure a rating still is', () => {
    expect(tasteMargin(1)).toBe(400);
    expect(tasteMargin(16)).toBe(100);
    expect(tasteMargin(100)).toBe(40);
    expect([2, 8, 20, 60].map(tasteConfidence)).toEqual(['too few votes', 'early', 'settling', 'steady']);
  });

  it('sorts prompts into tasks', () => {
    expect(classifyTasteTask('chat', 'Write a python function that reverses a list')).toBe('coding');
    expect(classifyTasteTask('chat', 'Open a ghost story in three sentences')).toBe('stories');
    expect(classifyTasteTask('chat', 'What is the difference between weather and climate?')).toBe('explain');
    expect(classifyTasteTask('chat', 'Summarize this email in two lines')).toBe('writing');
    expect(classifyTasteTask('chat', 'If I have 3 socks of 2 colours, how many must I draw to get a pair?')).toBe('reasoning');
    expect(classifyTasteTask('chat', 'hello there')).toBe('general');
    expect(classifyTasteTask('speech', 'Write a python function')).toBe('voice');
    expect(classifyTasteTask('music', 'lo-fi beats')).toBe('music');
  });
});

describe('taste test: page logic', () => {
  const contestant = (id: string, extra: Partial<TasteContestant> = {}): TasteContestant => ({ id, kind: 'chat', label: id, loaded: true, night_only: false, base: null, note: null, ...extra });
  const round = (states: ('done' | 'running' | 'failed')[], extra: Partial<TasteRound> = {}): TasteRound => ({
    id: 'tst_1', object: 'taste.round', kind: 'chat', task: 'stories', prompt: 'p', state: 'running', origin: 'you', pick: null, created_at: 0, voted_at: null,
    answers: states.map((state, i) => ({ label: 'ABCD'[i]!, state, text: state === 'done' ? 'x' : null, media: null, error: null, contestant: null, contestant_label: null, seconds: null, tokens_per_s: null, delta: null, rating: null, kept_job_id: null })),
    ...extra,
  });

  it('offers the kinds an account may taste', () => {
    expect(kindsFor((scope) => scope === 'llm')).toEqual(['chat']);
    expect(kindsFor((scope) => scope === 'sound' || scope === 'voice')).toEqual(['speech', 'sound', 'music']);
    expect(kindsFor(() => false)).toEqual([]);
  });

  it('reads a link from the chat composer', () => {
    expect(readLink(new URLSearchParams('prompt=Hello%20there&contestants=a,b&kind=speech'))).toEqual({ prompt: 'Hello there', kind: 'speech', contestants: ['a', 'b'], round: null });
    expect(readLink(new URLSearchParams('kind=video&round=tst_9'))).toMatchObject({ kind: null, round: 'tst_9', contestants: [] });
  });

  it('says why a tasting cannot start', () => {
    const three = [contestant('a'), contestant('b'), contestant('night', { night_only: true })];
    expect(startBlocked('', [], three, 3)).toMatch(/Write/);
    expect(startBlocked('hello', [], three, 3)).toBeNull();
    expect(startBlocked('hello', ['a'], three, 3)).toMatch(/at least two/);
    expect(startBlocked('hello', ['a', 'b'], three, 3)).toBeNull();
    expect(startBlocked('hello', [], [contestant('a'), contestant('night', { night_only: true })], 3)).toMatch(/two contestants/);
  });

  it('lets a vote in as soon as two answers are there', () => {
    expect(canVote(round(['done', 'running', 'running']))).toBe(false);
    expect(canVote(round(['done', 'done', 'running']))).toBe(true);
    expect(canVote(round(['done', 'done'], { state: 'voted', pick: 'A' }))).toBe(false);
    expect(roundLine(round(['done', 'done', 'running']))).toMatch(/2 answers are in, 1 still on the way/);
    expect(roundLine(round(['done', 'failed'], { state: 'failed' }))).toMatch(/nothing to compare/);
    expect(roundLine(round(['done', 'done'], { state: 'voted', pick: 'tie' }))).toBe('You called it a tie.');
    expect([deltaText(12.4), deltaText(-7.6), deltaText(0), deltaText(null)]).toEqual(['+12', '-8', '0', '']);
  });

  it('pairs a LoRA with its base', () => {
    const pairs = loraPairs([contestant('base'), contestant('lora', { base: 'base' }), contestant('orphan', { base: 'gone' })]);
    expect(pairs.map((p) => [p.lora.id, p.base.id])).toEqual([['lora', 'base']]);
  });
});

describe('taste test: the mock server', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 2, 12), toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const later = (seconds: number): void => void vi.setSystemTime(Date.now() + seconds * 1000);

  it('needs one of the llm, voice or sound scopes', () => {
    expect(routeNeed('POST', '/v1/taste/rounds')).toEqual(['llm', 'voice', 'sound']);
    expect(routeNeed('GET', '/v1/library/brain/status')).toEqual(expect.arrayContaining(['images', 'sound']));
  });

  it('hides the names until the vote, then moves the board', async () => {
    const h = harness();
    const before = await h.json<TasteLeaderboard>('/v1/taste/leaderboard');
    expect(before.boards.find((b) => b.task === 'stories')!.votes).toBe(41);
    const made = await h.json<TasteRound>('/v1/taste/rounds', { body: { prompt: 'Open a ghost story in three sentences', contestants: ['qwen3.8-27b', 'inkling-2-mini', 'gemma-4-e4b'] }, status: 202 });
    expect(made).toMatchObject({ kind: 'chat', task: 'stories', state: 'running', pick: null });
    expect(made.answers.every((a) => a.state === 'running' && a.text === null && a.contestant === null)).toBe(true);
    await h.json(`/v1/taste/rounds/${made.id}/vote`, { body: { pick: 'A' }, status: 409 });
    later(8);
    const ready = await h.json<TasteRound>(`/v1/taste/rounds/${made.id}`);
    expect(ready.state).toBe('ready');
    expect(new Set(ready.answers.map((a) => a.text)).size).toBe(3);
    expect(JSON.stringify(ready)).not.toMatch(/Inkling|Gemma|Qwen/);
    await h.json(`/v1/taste/rounds/${made.id}/vote`, { body: { pick: 'Q' }, status: 422 });
    const voted = await h.json<TasteRound>(`/v1/taste/rounds/${made.id}/vote`, { body: { pick: 'B' } });
    expect(voted).toMatchObject({ state: 'voted', pick: 'B' });
    expect(voted.answers.map((a) => a.contestant).sort()).toEqual(['gemma-4-e4b', 'inkling-2-mini', 'qwen3.8-27b']);
    expect(voted.answers[1]!.delta).toBeGreaterThan(0);
    expect(voted.answers[0]!.delta).toBeLessThan(0);
    await h.json(`/v1/taste/rounds/${made.id}/vote`, { body: { pick: 'A' }, status: 409 });
    const after = await h.json<TasteLeaderboard>('/v1/taste/leaderboard');
    expect(after.boards.find((b) => b.task === 'stories')!.votes).toBe(42);
    expect(after.votes).toBe(before.votes + 1);
  });

  it('keeps a night-only model out of live rounds, tastes voices with audio, and replays for a model', async () => {
    const h = harness();
    await h.json('/v1/taste/rounds', { body: { prompt: 'hello there', contestants: ['qwen3.8-27b', 'deepseek-v4.1-flash'] }, status: 422 });
    await h.json('/v1/taste/rounds', { body: { prompt: 'x' }, status: 422 });
    const voices = await h.json<TasteRound>('/v1/taste/rounds', { body: { kind: 'speech', prompt: 'The kettle sang before anyone was awake.' }, status: 202 });
    expect(voices.task).toBe('voice');
    later(10);
    const ready = await h.json<TasteRound>(`/v1/taste/rounds/${voices.id}`);
    expect(ready.answers[0]).toMatchObject({ state: 'done', text: null, media: `/v1/taste/rounds/${voices.id}/media/A` });
    const audio = await h.call('GET', ready.answers[0]!.media!);
    expect(audio.headers.get('Content-Type')).toBe('audio/wav');
    await h.json(`/v1/taste/rounds/${voices.id}/keep`, { body: { label: 'A' }, status: 409 });
    await h.json(`/v1/taste/rounds/${voices.id}/vote`, { body: { pick: 'tie' } });
    const kept = await h.json<TasteRound>(`/v1/taste/rounds/${voices.id}/keep`, { body: { label: 'A' } });
    expect(kept.answers[0]!.kept_job_id).toBeTruthy();

    const replay = await h.json<{ rounds: TasteRound[] }>('/v1/taste/retaste', { body: { model: 'gemma-4-e4b' }, status: 202 });
    expect(replay.rounds.length).toBeGreaterThan(0);
    expect(replay.rounds.every((r) => r.origin === 'retaste' && r.answers.length === 2)).toBe(true);
    expect((await h.json<{ rounds: TasteRound[] }>('/v1/taste/retaste', { body: { model: 'gemma-4-e4b' }, status: 202 })).rounds).toEqual([]);
    later(10);
    const waiting = await h.json<{ rounds: TasteRound[]; waiting: number }>('/v1/taste/rounds?state=waiting');
    expect(waiting.waiting).toBe(waiting.rounds.length);
    expect(waiting.rounds.length).toBe(replay.rounds.length + 1);
    await h.json(`/v1/taste/rounds/${replay.rounds[0]!.id}`, { method: 'DELETE' });
    await h.json(`/v1/taste/rounds/${replay.rounds[0]!.id}`, { status: 404 });
  });
});
