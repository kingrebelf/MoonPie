import { randomInt } from 'node:crypto';
import {
  TASTE_KINDS, TASTE_ROUTES, TASTE_START_RATING, VOICE_ENGINES, applyTasteVote, classifyTasteTask, tasteConfidence, tasteLabel, tasteMargin, tasteTask, tasteTasksOf,
  type PriorityClass, type Scope, type TasteAnswer, type TasteAnswerState, type TasteBoard, type TasteContestant, type TasteKind, type TasteLeaderboard, type TasteRound,
  type TasteRoundState, type TasteStanding,
} from '@moonpie/shared';
import { principalActor, principalAllows, type Principal } from '../auth/principal.js';
import { ApiError } from '../http/errors.js';
import { API_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import { randomId } from '../util/crypto.js';
import { errorMessage, isRecord, nowS } from '../util/misc.js';
import type { Api } from './api.js';
import { sendFile, type GeneratorsConfig } from './files.js';
import type { JobRecord } from './jobs.js';
import { MUSIC_ENGINES, SOUND_ENGINES, type Caller } from './kinds.js';
import { engineModel } from './voices.js';

/**
 * Taste Test (docs/TASTE-TEST.md): blind tastings between models.
 *
 * A round sends one prompt to two to four contestants: chat models through the LLM gateway (queued and accounted like
 * any chat request, as the caller), or the voice, sound and song engines through the job system (ordinary jobs of the
 * caller, hidden from the Library until one is kept). The round object never names a contestant before the vote: the
 * answers are A, B, C... in an order shuffled when the round was made. A vote reveals them and moves the caller's own
 * rating of each contestant for the round's task (`applyTasteVote`); ratings and rounds are per account.
 *
 * Re-tasting replays prompts an account already voted on for a chat model it has not tasted yet, against its current
 * favourites, in the `batch` class; the rounds wait for a vote. By hand (`POST /v1/taste/retaste`) or each night
 * (`generators.taste_test.retaste.auto`).
 */

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS taste_rounds (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    kind TEXT NOT NULL,
    task TEXT NOT NULL,
    prompt TEXT NOT NULL,
    state TEXT NOT NULL,
    origin TEXT NOT NULL DEFAULT 'you',
    contestants TEXT NOT NULL,
    pick TEXT,
    created_at REAL NOT NULL,
    voted_at REAL
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS taste_rounds_owner ON taste_rounds(owner, created_at);
  CREATE TABLE IF NOT EXISTS taste_ratings (
    owner TEXT NOT NULL,
    task TEXT NOT NULL,
    contestant TEXT NOT NULL,
    rating REAL NOT NULL,
    rounds INTEGER NOT NULL DEFAULT 0,
    wins INTEGER NOT NULL DEFAULT 0,
    ties INTEGER NOT NULL DEFAULT 0,
    losses INTEGER NOT NULL DEFAULT 0,
    updated_at REAL NOT NULL,
    PRIMARY KEY (owner, task, contestant)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS taste_seen (
    owner TEXT NOT NULL,
    contestant TEXT NOT NULL,
    seen_at REAL NOT NULL,
    PRIMARY KEY (owner, contestant)
  ) WITHOUT ROWID;
`;

const ROUND_ID = /^tst_[A-Za-z0-9]{8,40}$/;
const KIND_SCOPE: Record<TasteKind, Scope> = { chat: 'llm', speech: 'voice', sound: 'sound', music: 'sound' };
const PROMPT_MAX: Record<TasteKind, number> = { chat: 4000, speech: 600, sound: 600, music: 1000 };
const ANSWER_MAX_CHARS = 8000;
const AUDIO_MIME: Record<string, string> = { mp3: 'audio/mpeg', wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg', opus: 'audio/opus', aac: 'audio/aac' };

interface StoredContestant {
  key: string;
  label: string;
  state: TasteAnswerState;
  text: string | null;
  job_id: string | null;
  error: string | null;
  seconds: number | null;
  tps: number | null;
  delta: number | null;
  rating: number | null;
  kept: boolean;
}

interface RoundRow {
  id: string;
  owner: string;
  kind: TasteKind;
  task: string;
  prompt: string;
  state: TasteRoundState;
  origin: 'you' | 'retaste';
  contestants: string;
  pick: string | null;
  created_at: number;
  voted_at: number | null;
  [key: string]: unknown;
}

interface RatingRow extends TasteStanding {
  owner: string;
  task: string;
  contestant: string;
  [key: string]: unknown;
}

const bad = (message: string, param?: string): ApiError => new ApiError(422, 'invalid_request', message, param ? { param } : {});

/** The round's state from its answers: running while any is under way, ready with two or more to compare, else failed. */
export function roundStateOf(contestants: readonly Pick<StoredContestant, 'state'>[]): TasteRoundState {
  if (contestants.some((c) => c.state === 'waiting' || c.state === 'running')) return 'running';
  return contestants.filter((c) => c.state === 'done').length >= 2 ? 'ready' : 'failed';
}

/** A model's answer as shown: reasoning blocks removed, trimmed, capped. */
export function cleanAnswer(content: unknown): string {
  if (typeof content !== 'string') return '';
  return content.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/^[\s\S]*?<\/think>/, '').trim().slice(0, ANSWER_MAX_CHARS);
}

export class TasteService {
  /** Rounds whose contestants are being asked now, by round id (so a delete or shutdown can stop them). */
  private readonly running = new Map<string, AbortController>();
  private timer: NodeJS.Timeout | null = null;
  private lastNightly = '';
  private stopped = false;

  constructor(
    readonly api: Api,
    private readonly config: () => GeneratorsConfig,
  ) {
    this.db.exec(SCHEMA);
    // A media contestant is a job: its end is the answer.
    this.api.jobs.on('event', (_id, event) => {
      if (event.type !== 'done') return;
      const record = this.api.jobs.get(event.job.id);
      const tag = record?.params.meta.taste;
      if (record && isRecord(tag) && typeof tag.round === 'string') this.jobEnded(tag.round, record);
    });
  }

  private get ctx() {
    return this.api.ctx;
  }

  private get db() {
    return this.api.ctx.db;
  }

  get settings(): GeneratorsConfig['taste_test'] {
    return this.config().taste_test;
  }

  private requireEnabled(): void {
    if (!this.settings.enabled) throw new ApiError(503, 'model_unavailable', 'Taste Test is turned off on this server (generators.taste_test.enabled)');
  }

  private requireKind(principal: Principal, kind: TasteKind): void {
    if (!principalAllows(principal, KIND_SCOPE[kind])) throw new ApiError(403, 'scope_denied', `tasting ${kind === 'chat' ? 'chat models' : `${kind} engines`} needs the ${KIND_SCOPE[kind]} scope`);
  }

  // ---- contestants ---------------------------------------------------------------------------------------------

  /** Who can take part, for this caller: chat models it may use, engines installed on this server. */
  contestants(principal: Principal, kind: TasteKind): TasteContestant[] {
    const { pool } = this.api;
    if (kind === 'chat') {
      const allowed = this.ctx.accounts.models(principal);
      const nightOnly = new Set(this.settings.night_only_models);
      return this.ctx.models
        .list()
        .filter((model) => !model.embeddings && this.ctx.models.allowedFor(allowed, model) && (principal.kind !== 'key' || this.ctx.models.allowedFor(principal.key.models, model)))
        .map((model) => {
          const base = model.type === 'lora' ? (model as { base: string }).base : null;
          return {
            id: model.id,
            kind,
            label: model.label || model.id,
            loaded: this.ctx.replicas.endpoint(base ?? model.id) !== null,
            night_only: nightOnly.has(model.id),
            base,
            note: nightOnly.has(model.id) ? 'Joins only the nightly re-tastings: loading it evicts the other models.' : null,
          };
        });
    }
    const usable = (model: string): boolean => pool.hasGenerator(model) && !pool.unhealthyReason(model);
    const entry = (id: string, label: string, model: string, note: string | null = null): TasteContestant => ({ id, kind, label, loaded: pool.capacity(model) > 0, night_only: false, base: null, note });
    if (kind === 'speech') {
      const config = this.config();
      // Engines with voices of their own: a tasting gives every engine the same line and lets each use its default voice.
      return VOICE_ENGINES.filter((engine) => engine.builtin_voices && usable(engineModel(engine.id, config.voice_model, config.voice_engines))).map((engine) =>
        entry(engine.id, engine.label, engineModel(engine.id, config.voice_model, config.voice_engines), engine.commercial_use === 'no' ? 'Non-commercial licence' : null),
      );
    }
    if (kind === 'sound') return Object.entries(SOUND_ENGINES).filter(([, engine]) => usable(engine.model)).map(([id, engine]) => entry(id, engine.label, engine.model));
    return Object.entries(MUSIC_ENGINES).filter(([, engine]) => usable(engine.model)).map(([id, engine]) => entry(id, engine.label, engine.model, engine.commercial_use ? null : 'Non-commercial licence'));
  }

  /** The contestants of a round nobody chose: the favourites so far and the loaded ones first, never a night-only model. */
  private pick(owner: string, task: string, available: TasteContestant[], count: number): TasteContestant[] {
    const ratings = new Map(this.db.all<RatingRow>('SELECT * FROM taste_ratings WHERE owner = ? AND task = ?', owner, task).map((row) => [row.contestant, row]));
    const pool = available.filter((c) => !c.night_only);
    // Loaded first (no wait), then the least tasted (so every model gets votes), with a shuffle among equals.
    const scored = pool.map((c) => ({ c, loaded: c.loaded ? 0 : 1, rounds: ratings.get(c.id)?.rounds ?? 0, dice: randomInt(1_000_000) }));
    scored.sort((a, b) => a.loaded - b.loaded || a.rounds - b.rounds || a.dice - b.dice);
    return scored.slice(0, count).map((entry) => entry.c);
  }

  // ---- rounds --------------------------------------------------------------------------------------------------

  private row(owner: string, id: string): RoundRow {
    const row = ROUND_ID.test(id) ? this.db.get<RoundRow>('SELECT * FROM taste_rounds WHERE id = ? AND owner = ?', id, owner) : undefined;
    if (!row) throw new ApiError(404, 'not_found', 'Unknown tasting round');
    return row;
  }

  private stored(row: RoundRow): StoredContestant[] {
    try {
      const list = JSON.parse(row.contestants) as unknown;
      return Array.isArray(list) ? (list as StoredContestant[]) : [];
    } catch {
      return [];
    }
  }

  private save(id: string, contestants: StoredContestant[], extra: { pick?: string | null; votedAt?: number | null; task?: string } = {}): void {
    const voted = extra.pick !== undefined && extra.pick !== null;
    const row = this.db.get<RoundRow>('SELECT * FROM taste_rounds WHERE id = ?', id);
    if (!row) return;
    const state: TasteRoundState = voted || row.state === 'voted' ? 'voted' : roundStateOf(contestants);
    this.db.run(
      'UPDATE taste_rounds SET contestants = ?, state = ?, pick = COALESCE(?, pick), voted_at = COALESCE(?, voted_at), task = COALESCE(?, task) WHERE id = ?',
      JSON.stringify(contestants), state, extra.pick ?? null, extra.votedAt ?? null, extra.task ?? null, id,
    );
  }

  /** Change one contestant of a round (re-read first: several answers land at once). */
  private patch(id: string, index: number, change: Partial<StoredContestant>): void {
    this.db.transaction(() => {
      const row = this.db.get<RoundRow>('SELECT * FROM taste_rounds WHERE id = ?', id);
      if (!row) return;
      const contestants = this.stored(row);
      const current = contestants[index];
      if (!current) return;
      contestants[index] = { ...current, ...change };
      this.save(id, contestants);
    });
  }

  /** The round as its owner sees it: who answered what stays hidden until the vote. */
  view(row: RoundRow): TasteRound {
    const voted = row.state === 'voted';
    const answers: TasteAnswer[] = this.stored(row).map((c, index) => ({
      label: tasteLabel(index),
      state: c.state,
      text: c.state === 'done' ? c.text : null,
      media: c.state === 'done' && c.job_id ? TASTE_ROUTES.media.replace(':id', row.id).replace(':label', tasteLabel(index)) : null,
      // Before the vote an error would name the model ("no model named ..."): say only that it failed.
      error: c.state === 'failed' ? (voted ? c.error : 'This contestant could not answer.') : null,
      contestant: voted ? c.key : null,
      contestant_label: voted ? c.label : null,
      seconds: voted ? c.seconds : null,
      tokens_per_s: voted ? c.tps : null,
      delta: voted ? c.delta : null,
      rating: voted ? c.rating : null,
      kept_job_id: voted && c.kept ? c.job_id : null,
    }));
    return { id: row.id, object: 'taste.round', kind: row.kind, task: row.task, prompt: row.prompt, state: row.state, origin: row.origin, answers, pick: row.pick, created_at: row.created_at, voted_at: row.voted_at };
  }

  get(principal: Principal, id: string): TasteRound {
    return this.view(this.row(principalActor(principal), id));
  }

  list(principal: Principal, filter: { state?: string; limit: number }): { rounds: TasteRound[]; waiting: number } {
    const owner = principalActor(principal);
    const where = ['owner = ?'];
    const args: (string | number)[] = [owner];
    if (filter.state === 'waiting') where.push("state IN ('running','ready')");
    else if (filter.state === 'voted') where.push("state = 'voted'");
    const rows = this.db.all<RoundRow>(`SELECT * FROM taste_rounds WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ?`, ...args, filter.limit);
    return { rounds: rows.map((row) => this.view(row)), waiting: this.waitingCount(owner) };
  }

  private waitingCount(owner: string): number {
    return this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM taste_rounds WHERE owner = ? AND state = 'ready'", owner)?.n ?? 0;
  }

  /** `POST /v1/taste/rounds`: make a round and start asking. Answers at once; the client polls the round. */
  create(caller: Caller & { principal: Principal }, input: Record<string, unknown>, options: { origin?: 'you' | 'retaste'; cls?: PriorityClass; sequential?: boolean } = {}): TasteRound {
    this.requireEnabled();
    const principal = caller.principal;
    const kind = input.kind === undefined || input.kind === null ? 'chat' : input.kind;
    if (typeof kind !== 'string' || !(TASTE_KINDS as readonly string[]).includes(kind)) throw bad(`kind must be one of ${TASTE_KINDS.join(', ')}`, 'kind');
    const tasteKind = kind as TasteKind;
    this.requireKind(principal, tasteKind);
    if (caller.incognito) throw bad('A tasting is kept (its vote feeds your leaderboard), so it cannot be made incognito. Leave incognito to taste.');
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    if (prompt.length < 2) throw bad('prompt is required: what every contestant is asked', 'prompt');
    if (prompt.length > PROMPT_MAX[tasteKind]) throw bad(`prompt must be at most ${PROMPT_MAX[tasteKind]} characters for a ${tasteKind} tasting`, 'prompt');
    let task = classifyTasteTask(tasteKind, prompt);
    if (input.task !== undefined && input.task !== null) {
      const named = tasteTask(String(input.task));
      if (!named || named.kind !== tasteKind) throw bad(`task must be one of ${tasteTasksOf(tasteKind).map((t) => t.id).join(', ')}`, 'task');
      task = named.id;
    }
    const owner = principalActor(principal);
    const settings = this.settings;
    const open = this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM taste_rounds WHERE owner = ? AND state = 'running' AND origin = 'you'", owner)?.n ?? 0;
    if ((options.origin ?? 'you') === 'you' && open >= settings.max_open_rounds) throw new ApiError(429, 'rate_limited', `You have ${open} tastings still being answered. Wait for one to finish.`, { retryAfterS: 10 });
    const available = this.contestants(principal, tasteKind);
    let chosen: TasteContestant[];
    if (input.contestants === undefined || input.contestants === null) {
      chosen = this.pick(owner, task, available, settings.max_contestants);
    } else {
      if (!Array.isArray(input.contestants) || input.contestants.some((id) => typeof id !== 'string')) throw bad('contestants must be a list of model or engine ids', 'contestants');
      const ids = [...new Set(input.contestants as string[])];
      if (ids.length < 2 || ids.length > settings.max_contestants) throw bad(`Choose 2 to ${settings.max_contestants} different contestants`, 'contestants');
      chosen = ids.map((id) => {
        const found = available.find((c) => c.id === id);
        if (!found) throw bad(`"${id}" cannot take part: it is not installed, not allowed for your account, or not a ${tasteKind} contestant`, 'contestants');
        if (found.night_only && options.origin !== 'retaste') throw bad(`${found.label} joins only the nightly re-tastings on this server (loading it evicts the other models)`, 'contestants');
        return found;
      });
    }
    if (chosen.length < 2) {
      throw new ApiError(409, 'conflict', tasteKind === 'chat' ? 'A tasting needs at least two chat models your account may use. Add one in Models.' : `A ${tasteKind} tasting needs at least two engines installed on this server; it has ${chosen.length}.`);
    }
    // The order on screen has nothing to do with who is who.
    const shuffled = [...chosen];
    for (let i = shuffled.length - 1; i > 0; i -= 1) {
      const j = randomInt(i + 1);
      [shuffled[i], shuffled[j]] = [shuffled[j] as TasteContestant, shuffled[i] as TasteContestant];
    }
    const contestants: StoredContestant[] = shuffled.map((c) => ({ key: c.id, label: c.label, state: 'waiting', text: null, job_id: null, error: null, seconds: null, tps: null, delta: null, rating: null, kept: false }));
    const id = `tst_${randomId(16)}`;
    const now = nowS();
    this.db.run(
      'INSERT INTO taste_rounds (id, owner, kind, task, prompt, state, origin, contestants, pick, created_at, voted_at) VALUES (?,?,?,?,?,?,?,?,NULL,?,NULL)',
      id, owner, tasteKind, task, prompt, 'running', options.origin ?? 'you', JSON.stringify(contestants), now,
    );
    for (const c of chosen) this.db.run('INSERT OR IGNORE INTO taste_seen (owner, contestant, seen_at) VALUES (?,?,?)', owner, `${tasteKind}:${c.id}`, now);
    this.trim(owner);
    const nightOnly = new Set(this.settings.night_only_models);
    if (tasteKind === 'chat') void this.askChat(id, principal, prompt, contestants, options.cls, options.sequential === true, nightOnly);
    else this.askMedia(id, { ...caller, ...(options.cls ? { cls: options.cls } : {}) }, tasteKind, prompt, contestants);
    return this.view(this.row(owner, id));
  }

  /** Beyond `keep_rounds`, the oldest voted or failed rounds of an account go (with the hidden media of theirs). */
  private trim(owner: string): void {
    const keep = this.settings.keep_rounds;
    const extra = this.db.all<RoundRow>("SELECT * FROM taste_rounds WHERE owner = ? AND state IN ('voted','failed') ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?", owner, keep);
    for (const row of extra) this.drop(row);
  }

  private drop(row: RoundRow): void {
    this.running.get(row.id)?.abort();
    this.running.delete(row.id);
    for (const c of this.stored(row)) {
      if (!c.job_id || c.kept) continue;
      const job = this.api.jobs.get(c.job_id);
      if (!job) continue;
      if (this.api.jobs.isActive(job.id)) {
        // Let the sweep take it once it has stopped.
        this.api.jobs.patchMeta(job, { keep: false });
        void this.api.jobs.cancel(job.id).catch(() => undefined);
        continue;
      }
      try {
        this.api.jobs.remove(job);
      } catch {
        // gone already
      }
    }
    this.db.run('DELETE FROM taste_rounds WHERE id = ?', row.id);
  }

  remove(principal: Principal, id: string): Record<string, unknown> {
    this.drop(this.row(principalActor(principal), id));
    return { id, object: 'taste.round', deleted: true };
  }

  // ---- asking --------------------------------------------------------------------------------------------------

  private async askChat(id: string, principal: Principal, prompt: string, contestants: StoredContestant[], cls: PriorityClass | undefined, sequential: boolean, nightOnly: Set<string>): Promise<void> {
    const abort = new AbortController();
    this.running.set(id, abort);
    const settings = this.settings;
    const one = async (index: number): Promise<void> => {
      const contestant = contestants[index] as StoredContestant;
      if (abort.signal.aborted) return;
      this.patch(id, index, { state: 'running' });
      const started = Date.now();
      try {
        const admission = this.ctx.llm.admit(principal, contestant.key, cls);
        const result = await this.ctx.llm.runJson({
          admission,
          requestId: `req_tst${randomId(17)}`,
          route: TASTE_ROUTES.rounds,
          kind: 'chat',
          body: { model: admission.model.id, messages: [{ role: 'user', content: prompt }], max_tokens: settings.max_tokens, temperature: 0.7, chat_template_kwargs: { enable_thinking: false } },
          clientIp: null,
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(settings.answer_timeout_s * 1000)]),
        });
        const text = cleanAnswer((result.body as { choices?: { message?: { content?: unknown } }[] }).choices?.[0]?.message?.content);
        if (!text) throw new Error('the model gave an empty answer');
        const seconds = (Date.now() - started) / 1000;
        const tps = result.usage.tokensPerS ?? (result.usage.outputTokens > 0 && seconds > 0 ? result.usage.outputTokens / seconds : null);
        this.patch(id, index, { state: 'done', text, seconds: Math.round(seconds * 10) / 10, tps: tps === null ? null : Math.round(tps * 10) / 10 });
      } catch (error) {
        if (abort.signal.aborted) return;
        this.patch(id, index, { state: 'failed', error: errorMessage(error).slice(0, 300) });
      }
    };
    try {
      const order = contestants.map((_, index) => index);
      if (sequential) {
        // A re-tasting: one model at a time, the ones that evict everything last.
        order.sort((a, b) => Number(nightOnly.has((contestants[a] as StoredContestant).key)) - Number(nightOnly.has((contestants[b] as StoredContestant).key)));
        for (const index of order) await one(index);
      } else {
        await Promise.all(order.map((index) => one(index)));
      }
    } finally {
      if (this.running.get(id) === abort) this.running.delete(id);
    }
  }

  private askMedia(id: string, caller: Caller & { principal: Principal }, kind: TasteKind, prompt: string, contestants: StoredContestant[]): void {
    const config = this.config();
    contestants.forEach((contestant, index) => {
      try {
        // Hidden: not in the Library while the round is blind. Kept from the sweep until the round goes.
        const meta = { hidden: true, keep: true, taste: { round: id, label: tasteLabel(index) } };
        let job: JobRecord;
        if (kind === 'speech') {
          job = this.api.gen.speech(caller, { input: prompt, engine: contestant.key, response_format: 'mp3' }, config.voice_model, null, null, { engineModels: config.voice_engines, meta });
        } else if (kind === 'sound') {
          job = this.api.gen.sounds(caller, { prompt, engine: contestant.key, seconds: 5, variations: 1 })[0] as JobRecord;
          this.api.jobs.patchMeta(job, meta);
        } else {
          job = this.api.gen.music(caller, { prompt, engine: contestant.key, instrumental: true, seconds: 30, variations: 1 }, { variations: 1, meta })[0] as JobRecord;
          this.api.jobs.patchMeta(job, meta);
        }
        this.patch(id, index, { state: 'running', job_id: job.id });
        // Finished before the tag was on it (a cached or instant job): read it now.
        const current = this.api.jobs.get(job.id);
        if (current && !this.api.jobs.isActive(current.id) && ['succeeded', 'failed', 'cancelled'].includes(current.state)) this.jobEnded(id, current);
      } catch (error) {
        this.patch(id, index, { state: 'failed', error: errorMessage(error).slice(0, 300) });
      }
    });
  }

  private jobEnded(roundId: string, job: JobRecord): void {
    const row = this.db.get<RoundRow>('SELECT * FROM taste_rounds WHERE id = ?', roundId);
    if (!row) return;
    const index = this.stored(row).findIndex((c) => c.job_id === job.id);
    if (index < 0) return;
    if (job.state === 'succeeded' && this.audioOf(job)) {
      const seconds = job.startedAt && job.finishedAt ? Math.round((job.finishedAt - job.startedAt) * 10) / 10 : null;
      this.patch(roundId, index, { state: 'done', seconds });
    } else {
      this.patch(roundId, index, { state: 'failed', error: (job.error?.message ?? `the job was ${job.state}`).slice(0, 300) });
    }
  }

  /** The audio file of a media contestant's job. */
  private audioOf(job: JobRecord): { path: string; mime: string } | null {
    for (const name of job.outputs) {
      const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '';
      const mime = AUDIO_MIME[ext];
      const path = mime ? this.api.jobs.file(job, name) : null;
      if (mime && path) return { path, mime };
    }
    return null;
  }

  /** `GET /v1/taste/rounds/{id}/media/{label}`: an answer's audio, with nothing in the response that names its maker. */
  media(rc: RouteContext, principal: Principal, id: string, label: string): void {
    const row = this.row(principalActor(principal), id);
    const contestant = this.stored(row)[label.length === 1 ? label.toUpperCase().charCodeAt(0) - 65 : -1];
    const job = contestant?.job_id ? this.api.jobs.get(contestant.job_id) : null;
    const audio = job && contestant?.state === 'done' ? this.audioOf(job) : null;
    if (!audio) throw new ApiError(404, 'not_found', 'This answer has no audio (yet)');
    sendFile(rc, audio.path, { mime: audio.mime, cacheControl: 'private, no-store' });
  }

  // ---- voting --------------------------------------------------------------------------------------------------

  private standings(owner: string, task: string): Record<string, TasteStanding> {
    const out: Record<string, TasteStanding> = {};
    for (const row of this.db.all<RatingRow>('SELECT * FROM taste_ratings WHERE owner = ? AND task = ?', owner, task)) {
      out[row.contestant] = { rating: row.rating, rounds: row.rounds, wins: row.wins, ties: row.ties, losses: row.losses };
    }
    return out;
  }

  /** `POST /v1/taste/rounds/{id}/vote`: pick an answer (or `tie`); the names turn over and the ratings move. */
  vote(principal: Principal, id: string, input: Record<string, unknown>): TasteRound {
    const owner = principalActor(principal);
    return this.db.transaction(() => {
      const row = this.row(owner, id);
      if (row.state === 'voted') throw new ApiError(409, 'conflict', 'You have voted on this round already');
      const contestants = this.stored(row);
      const done = contestants.filter((c) => c.state === 'done');
      if (done.length < 2) throw new ApiError(409, 'conflict', row.state === 'running' ? 'Wait for at least two answers before you vote' : 'This round has fewer than two answers to compare');
      const pick = typeof input.pick === 'string' ? input.pick.trim() : '';
      let winner: string | null = null;
      if (pick.toLowerCase() !== 'tie') {
        const index = pick.length === 1 ? pick.toUpperCase().charCodeAt(0) - 65 : -1;
        const picked = contestants[index];
        if (!picked || picked.state !== 'done') throw bad('pick must be the letter of an answer that arrived, or "tie"', 'pick');
        winner = picked.key;
      }
      let task = row.task;
      if (input.task !== undefined && input.task !== null) {
        const named = tasteTask(String(input.task));
        if (!named || named.kind !== row.kind) throw bad(`task must be one of ${tasteTasksOf(row.kind).map((t) => t.id).join(', ')}`, 'task');
        task = named.id;
      }
      // An answer still on its way when the vote came is out of this round.
      for (const c of contestants) {
        if (c.state === 'waiting' || c.state === 'running') {
          c.state = 'failed';
          c.error = 'It had not answered when you voted.';
        }
      }
      this.running.get(id)?.abort();
      this.running.delete(id);
      const before = this.standings(owner, task);
      const after = applyTasteVote(before, done.map((c) => c.key), winner);
      const now = nowS();
      for (const c of done) {
        const next = after[c.key] as TasteStanding;
        c.delta = Math.round((next.rating - (before[c.key]?.rating ?? TASTE_START_RATING)) * 10) / 10;
        c.rating = next.rating;
        this.db.run(
          `INSERT INTO taste_ratings (owner, task, contestant, rating, rounds, wins, ties, losses, updated_at) VALUES (?,?,?,?,?,?,?,?,?)
           ON CONFLICT(owner, task, contestant) DO UPDATE SET rating = excluded.rating, rounds = excluded.rounds, wins = excluded.wins, ties = excluded.ties, losses = excluded.losses, updated_at = excluded.updated_at`,
          owner, task, c.key, next.rating, next.rounds, next.wins, next.ties, next.losses, now,
        );
      }
      this.save(id, contestants, { pick: winner === null ? 'tie' : pick.toUpperCase(), votedAt: now, task });
      // The losers' media may go with the next sweep; the round keeps the winner's until the round itself goes.
      return this.view(this.row(owner, id));
    });
  }

  /** `POST /v1/taste/rounds/{id}/keep`: after the vote, put an answer's audio in the Library as an ordinary result. */
  keep(principal: Principal, id: string, input: Record<string, unknown>): TasteRound {
    const owner = principalActor(principal);
    const row = this.row(owner, id);
    if (row.state !== 'voted') throw new ApiError(409, 'conflict', 'Vote first: keeping an answer shows who made it');
    const label = typeof input.label === 'string' ? input.label.toUpperCase() : '';
    const contestants = this.stored(row);
    const index = label.length === 1 ? label.charCodeAt(0) - 65 : -1;
    const contestant = contestants[index];
    const job = contestant?.job_id ? this.api.jobs.get(contestant.job_id) : null;
    if (!contestant || !job || contestant.state !== 'done') throw bad('label must be the letter of an answer with audio', 'label');
    this.api.jobs.patchMeta(job, { hidden: false, keep: false, name: job.params.meta.name ?? `Taste test ${label}: ${row.prompt.slice(0, 60)}` });
    contestant.kept = true;
    this.save(id, contestants);
    return this.view(this.row(owner, id));
  }

  // ---- the board -----------------------------------------------------------------------------------------------

  leaderboard(principal: Principal): TasteLeaderboard {
    const owner = principalActor(principal);
    const rows = this.db.all<RatingRow>('SELECT * FROM taste_ratings WHERE owner = ? ORDER BY rating DESC, contestant', owner);
    const votes = new Map(this.db.all<{ task: string; n: number }>("SELECT task, COUNT(*) AS n FROM taste_rounds WHERE owner = ? AND state = 'voted' GROUP BY task", owner).map((row) => [row.task, row.n]));
    const labels = new Map<string, string>();
    for (const kind of TASTE_KINDS) {
      try {
        for (const c of this.contestants(principal, kind)) labels.set(`${kind}:${c.id}`, c.label);
      } catch {
        // a kind this caller cannot use: its old rows keep their ids as labels
      }
    }
    const boards: TasteBoard[] = [];
    for (const row of rows) {
      const task = tasteTask(row.task);
      if (!task) continue;
      let board = boards.find((b) => b.task === task.id);
      if (!board) boards.push((board = { task: task.id, kind: task.kind, label: task.label, votes: votes.get(task.id) ?? 0, rows: [] }));
      board.rows.push({
        contestant: row.contestant, label: labels.get(`${task.kind}:${row.contestant}`) ?? row.contestant,
        rating: Math.round(row.rating), rounds: row.rounds, wins: row.wins, ties: row.ties, losses: row.losses,
        margin: tasteMargin(row.rounds), confidence: tasteConfidence(row.rounds),
      });
    }
    boards.sort((a, b) => b.votes - a.votes || a.label.localeCompare(b.label));
    return { boards, votes: [...votes.values()].reduce((sum, n) => sum + n, 0), waiting: this.waitingCount(owner) };
  }

  // ---- re-tasting ------------------------------------------------------------------------------------------------

  /** Prompts this account voted on, the newest first, one per task before a second of any. */
  private savedPrompts(owner: string, limit: number): { prompt: string; task: string }[] {
    const rows = this.db.all<{ prompt: string; task: string }>("SELECT prompt, task FROM taste_rounds WHERE owner = ? AND kind = 'chat' AND state = 'voted' ORDER BY voted_at DESC LIMIT 400", owner);
    const seen = new Set<string>();
    const unique = rows.filter((row) => (seen.has(row.prompt) ? false : (seen.add(row.prompt), true)));
    const out: { prompt: string; task: string }[] = [];
    const perTask = new Map<string, number>();
    for (let pass = 0; out.length < limit && pass < limit; pass += 1) {
      for (const row of unique) {
        if (out.length >= limit) break;
        if (out.includes(row) || (perTask.get(row.task) ?? 0) > pass) continue;
        out.push(row);
        perTask.set(row.task, (perTask.get(row.task) ?? 0) + 1);
      }
    }
    return out;
  }

  /**
   * Replay saved prompts for one chat model against the account's favourites per task (up to two of them). The rounds
   * run one contestant at a time in the `batch` class and then wait for a vote. Returns the rounds made.
   */
  retaste(caller: Caller & { principal: Principal }, modelId: string, limit?: number): TasteRound[] {
    this.requireEnabled();
    const principal = caller.principal;
    this.requireKind(principal, 'chat');
    const owner = principalActor(principal);
    const available = this.contestants(principal, 'chat');
    const target = available.find((c) => c.id === modelId);
    if (!target) throw bad(`"${modelId}" is not a chat model your account may use`, 'model');
    const prompts = this.savedPrompts(owner, Math.max(1, Math.min(limit ?? this.settings.retaste.prompts, 30)));
    if (!prompts.length) throw new ApiError(409, 'conflict', 'There is nothing to replay yet: vote on a few chat tastings first');
    const rounds: TasteRound[] = [];
    for (const saved of prompts) {
      // Already waiting for a vote with this model and prompt: do not ask again.
      const pending = this.db.all<RoundRow>("SELECT * FROM taste_rounds WHERE owner = ? AND prompt = ? AND state IN ('running','ready')", owner, saved.prompt);
      if (pending.some((row) => this.stored(row).some((c) => c.key === target.id))) continue;
      const ratings = this.db.all<RatingRow>('SELECT * FROM taste_ratings WHERE owner = ? AND task = ? ORDER BY rating DESC', owner, saved.task);
      const rivals = ratings.map((row) => available.find((c) => c.id === row.contestant && c.id !== target.id && !c.night_only)).filter((c): c is TasteContestant => Boolean(c));
      // A LoRA is always tasted against its base.
      const base = target.base ? available.find((c) => c.id === target.base) : undefined;
      const others = [...new Set([...(base ? [base] : []), ...rivals])].slice(0, Math.max(1, Math.min(2, this.settings.max_contestants - 1)));
      if (!others.length) {
        const any = available.find((c) => c.id !== target.id && !c.night_only);
        if (!any) break;
        others.push(any);
      }
      try {
        rounds.push(this.create(caller, { prompt: saved.prompt, kind: 'chat', task: saved.task, contestants: [target.id, ...others.map((c) => c.id)] }, { origin: 'retaste', cls: 'batch', sequential: true }));
      } catch (error) {
        this.ctx.log.info({ err: errorMessage(error), model: target.id }, 'taste test: a re-tasting round could not be made');
      }
    }
    return rounds;
  }

  /** The principal behind `user:<id>` or `key:<id>`, when it still exists and may be used. */
  private principalOf(owner: string): Principal | null {
    const [type, id] = owner.split(':');
    if (!id) return null;
    if (type === 'user') {
      const user = this.ctx.users.get(id);
      return user && !user.disabled ? { kind: 'session', user, sessionHash: '', csrf: '', expiresAt: 0 } : null;
    }
    if (type === 'key') {
      const key = this.ctx.keys.get(id);
      return key && this.ctx.keys.usable(key) ? { kind: 'key', key: this.ctx.keys.cap(key) } : null;
    }
    return null;
  }

  /**
   * The nightly pass: for every account that has voted, chat models it has not tasted yet are replayed. The first
   * time an account is seen its current models only are noted (nothing is replayed for a whole library at once).
   * Returns how many rounds were made.
   */
  nightly(): number {
    if (!this.settings.enabled) return 0;
    let made = 0;
    const owners = this.db.all<{ owner: string }>("SELECT DISTINCT owner FROM taste_rounds WHERE kind = 'chat' AND state = 'voted'");
    for (const { owner } of owners) {
      try {
        const principal = this.principalOf(owner);
        if (!principal || !principalAllows(principal, 'llm')) continue;
        const seen = new Set(this.db.all<{ contestant: string }>("SELECT contestant FROM taste_seen WHERE owner = ? AND contestant LIKE 'chat:%'", owner).map((row) => row.contestant.slice(5)));
        const fresh = this.contestants(principal, 'chat').filter((c) => !seen.has(c.id));
        const noted = this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM taste_seen WHERE owner = ? AND contestant = 'nightly:noted'", owner)?.n ?? 0;
        const now = nowS();
        for (const c of fresh) this.db.run('INSERT OR IGNORE INTO taste_seen (owner, contestant, seen_at) VALUES (?,?,?)', owner, `chat:${c.id}`, now);
        this.db.run("INSERT OR IGNORE INTO taste_seen (owner, contestant, seen_at) VALUES (?, 'nightly:noted', ?)", owner, now);
        if (!noted) continue;
        for (const c of fresh) made += this.retaste({ principal, cls: 'batch' }, c.id).length;
      } catch (error) {
        this.ctx.log.info({ err: errorMessage(error), owner }, 'taste test: the nightly re-tasting skipped an account');
      }
    }
    return made;
  }

  // ---- life cycle ------------------------------------------------------------------------------------------------

  start(): void {
    // Rounds a restart interrupted: chat answers in flight are lost; media jobs are picked up again by the job system.
    for (const row of this.db.all<RoundRow>("SELECT * FROM taste_rounds WHERE state = 'running'")) {
      const contestants = this.stored(row);
      let changed = false;
      for (const c of contestants) {
        if (c.state !== 'waiting' && c.state !== 'running') continue;
        const job = c.job_id ? this.api.jobs.get(c.job_id) : null;
        if (job && this.api.jobs.isActive(job.id)) continue;
        if (job && job.state === 'succeeded' && this.audioOf(job)) c.state = 'done';
        else {
          c.state = 'failed';
          c.error = 'The server restarted before it answered.';
        }
        changed = true;
      }
      if (changed) this.save(row.id, contestants);
    }
    this.timer = setInterval(() => this.tick(), 60_000);
    this.timer.unref();
  }

  /** Once a day, in the hour set, when the nightly re-tasting is on. */
  tick(now = new Date()): number {
    const { retaste } = this.settings;
    if (this.stopped || !retaste.auto || now.getHours() !== retaste.hour) return 0;
    const day = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
    if (this.lastNightly === day) return 0;
    this.lastNightly = day;
    return this.nightly();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    for (const abort of this.running.values()) abort.abort();
    this.running.clear();
  }
}

export function tasteRoutes(service: TasteService): RouteDef[] {
  const auth: RouteDef['auth'] = { anyScope: ['llm', 'voice', 'sound'] };
  const who = (rc: RouteContext): Principal => rc.principal as Principal;
  const body = (rc: RouteContext): Record<string, unknown> => (isRecord(rc.req.body) ? rc.req.body : {});
  const param = (rc: RouteContext, name: string): string => (rc.req.params as Record<string, string | undefined>)[name] ?? '';
  const query = (rc: RouteContext, name: string): string | undefined => {
    const value = (rc.req.query as Record<string, string | string[] | undefined>)[name];
    return Array.isArray(value) ? value[0] : value;
  };
  const route = (method: RouteDef['method'], path: string, handler: RouteDef['handler'], extra: Partial<RouteDef> = {}): RouteDef => ({ method, path, profiles: API_PROFILES, auth, dialect: 'moonpie', handler, ...extra });
  const kindOf = (rc: RouteContext): TasteKind => {
    const kind = query(rc, 'kind') ?? 'chat';
    if (!(TASTE_KINDS as readonly string[]).includes(kind)) throw bad(`kind must be one of ${TASTE_KINDS.join(', ')}`, 'kind');
    return kind as TasteKind;
  };
  return [
    route('GET', TASTE_ROUTES.contestants, (rc) => {
      const kind = kindOf(rc);
      const allowed = principalAllows(who(rc), KIND_SCOPE[kind]);
      return { kind, enabled: service.settings.enabled, max_contestants: service.settings.max_contestants, contestants: allowed ? service.contestants(who(rc), kind) : [] };
    }),
    route('POST', TASTE_ROUTES.rounds, (rc) => {
      const round = service.create({ ...service.api.caller(rc, who(rc)), principal: who(rc) }, body(rc));
      void rc.reply.code(202).header('Location', TASTE_ROUTES.round.replace(':id', round.id));
      return round;
    }, { generation: true }),
    route('GET', TASTE_ROUTES.rounds, (rc) => service.list(who(rc), { state: query(rc, 'state'), limit: Math.max(1, Math.min(100, Math.trunc(Number(query(rc, 'limit') ?? 30)) || 30)) })),
    route('GET', TASTE_ROUTES.round, (rc) => service.get(who(rc), param(rc, 'id'))),
    route('DELETE', TASTE_ROUTES.round, (rc) => service.remove(who(rc), param(rc, 'id'))),
    route('POST', TASTE_ROUTES.vote, (rc) => service.vote(who(rc), param(rc, 'id'), body(rc))),
    route('POST', TASTE_ROUTES.keep, (rc) => service.keep(who(rc), param(rc, 'id'), body(rc))),
    route('GET', TASTE_ROUTES.media, (rc) => service.media(rc, who(rc), param(rc, 'id'), param(rc, 'label'))),
    route('GET', TASTE_ROUTES.leaderboard, (rc) => service.leaderboard(who(rc))),
    route('POST', TASTE_ROUTES.retaste, (rc) => {
      const input = body(rc);
      if (typeof input.model !== 'string' || !input.model) throw bad('model is required: the chat model to replay your saved prompts for', 'model');
      const rounds = service.retaste({ ...service.api.caller(rc, who(rc)), principal: who(rc) }, input.model, typeof input.prompts === 'number' ? input.prompts : undefined);
      void rc.reply.code(202);
      return { rounds };
    }, { generation: true }),
  ];
}
