import {
  RADIO_PRESETS, RADIO_STATION_ID_RE, RadioStationInputSchema, cleanSpoken, composeBrief, hostLine, hostMessages, rankCandidates, spokenTime, systemTimeZone, tasteOf,
  zonedParts, type HostFacts, type RadioCandidate, type RadioConfig, type RadioInfo, type RadioItem, type RadioQueue, type RadioStation,
} from '@moonpie/shared';
import { identityOf } from '../agents/sessions.js';
import { isAdmin, principalAllows, type Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import type { GeneratorsExtension } from '../generators/index.js';
import type { Api } from '../generators/api.js';
import type { JobRecord } from '../generators/jobs.js';
import { mineSql } from '../generators/jobs.js';
import { MUSIC_ENGINES } from '../generators/kinds.js';
import { lyricsMessages, parseLyrics } from '../generators/music.js';
import { ApiError, notFound } from '../http/errors.js';
import { randomId } from '../util/crypto.js';
import { errorMessage, isRecord, nowS } from '../util/misc.js';
import type { RadioStore, StationRow } from './store.js';

export interface RadioServiceOptions {
  ctx: AppContext;
  store: RadioStore;
  config: () => RadioConfig;
  generators: () => GeneratorsExtension | null;
  /** Test hooks. Never derived from request data. */
  test?: { now?: () => number; rand?: () => number; llm?: (principal: Principal, messages: { role: string; content: string }[], maxTokens: number) => Promise<string> };
}

/** Songs kept ready ahead of the one playing. */
const BUFFER_SONGS = 3;
/** Unheard new songs a station keeps in stock before it stops composing. */
const FRESH_STOCK = 2;
const SOUND_JINGLE_MODEL = 'sound-sa3';
const VOICE_FALLBACK = 'af_heart';

interface Entry {
  id: string;
  type: 'song' | 'break';
  jobId: string | null;
  origin: RadioItem['origin'];
  state: RadioItem['state'];
  title: string;
  style: string;
  text: string | null;
  /** A break whose line is being written or spoken. */
  preparing: boolean;
  /** The mp3 made for streaming, once the export finished. */
  mp3: string | null;
  /** The mp3 export was started (one try per entry). */
  warmed: boolean;
}

interface Live {
  /** The last check-in of a player that is playing: what "on air" is measured from. */
  lastSeen: number;
  /** The last call of any kind: a queue nobody looked at for a while starts over. */
  touched: number;
  now: Entry | null;
  next: Entry[];
  sinceBreak: number;
  lastSong: string | null;
  /** Requested songs still being composed: they go to the front when done. */
  requests: Set<string>;
  composing: boolean;
  /** Jobs the host already talked about. */
  mentioned: Set<string>;
  lastBreakAt: number;
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '');

/** Pie Radio: stations, the play queue of each, the host's breaks and the background composer. Routes: `routes.ts`. */
export class RadioService {
  private readonly live = new Map<string, Live>();
  private sweeper: NodeJS.Timeout | null = null;
  private readonly pending = new Set<Promise<unknown>>();
  private stopped = false;

  constructor(private readonly options: RadioServiceOptions) {}

  private get ctx(): AppContext {
    return this.options.ctx;
  }
  private get store(): RadioStore {
    return this.options.store;
  }
  private now(): number {
    return this.options.test?.now?.() ?? nowS();
  }
  private rand = (): number => (this.options.test?.rand ?? Math.random)();

  private api(): Api {
    const api = this.options.generators()?.api;
    if (!api) throw new ApiError(503, 'model_unavailable', 'the generators are not running on this server');
    return api;
  }

  private track<T>(work: Promise<T>): void {
    const guarded = work.catch((error: unknown) => this.ctx.log.warn({ error: errorMessage(error) }, 'radio: background step failed')).finally(() => this.pending.delete(guarded));
    this.pending.add(guarded);
  }

  // ---- lifecycle ----

  start(): void {
    this.sweeper = setInterval(() => {
      try {
        this.expire();
      } catch (error) {
        this.ctx.log.warn({ error: errorMessage(error) }, 'radio: could not expire old composed songs');
      }
    }, 3_600_000);
    this.sweeper.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.sweeper) clearInterval(this.sweeper);
    await Promise.race([Promise.allSettled([...this.pending]), new Promise((resolve) => setTimeout(resolve, 3000))]);
  }

  // ---- what this server can do ----

  private canCompose(): string | null {
    if (!this.options.config().compose_new_songs) return 'Composing new songs is turned off in Settings.';
    const api = this.options.generators()?.api;
    if (!api) return 'The generators are not running on this server.';
    const model = MUSIC_ENGINES.ace.model;
    if (!api.pool.hasGenerator(model)) return 'The music model (ACE-Step) is not installed on this server.';
    const unhealthy = api.pool.unhealthyReason(model);
    return unhealthy ? `The music model is not available: ${unhealthy}` : null;
  }

  private canSpeak(): boolean {
    const api = this.options.generators()?.api;
    if (!api) return false;
    const model = api.voiceCompanion() ?? api.config().voice_model;
    return api.pool.hasGenerator(model) && !api.pool.unhealthyReason(model);
  }

  private canJingle(): boolean {
    const api = this.options.generators()?.api;
    return !!api && api.pool.hasGenerator(SOUND_JINGLE_MODEL) && !api.pool.unhealthyReason(SOUND_JINGLE_MODEL);
  }

  async info(principal: Principal): Promise<RadioInfo> {
    const config = this.options.config();
    const why = this.canCompose();
    let voices: { id: string; name: string }[] = [];
    if (principalAllows(principal, 'voice') && this.canSpeak()) {
      try {
        const listed = await this.api().speechVoicesList(principal, 'batch');
        const rows = [...(Array.isArray(listed.library) ? (listed.library as unknown[]) : []), ...(Array.isArray(listed.data) ? (listed.data as unknown[]) : [])];
        voices = rows.flatMap((row) => {
          const r = row as { id?: unknown; name?: unknown; alias_of?: unknown };
          return typeof r.id === 'string' && !r.alias_of ? [{ id: r.id, name: typeof r.name === 'string' && r.name ? r.name : r.id }] : [];
        }).slice(0, 200);
      } catch {
        voices = [];
      }
    }
    return {
      enabled: config.enabled,
      presets: [...RADIO_PRESETS],
      max_stations: config.max_stations,
      can_compose: why === null,
      can_speak: this.canSpeak() && principalAllows(principal, 'voice'),
      can_jingle: this.canJingle(),
      compose_why_not: why,
      voices,
      limits: { songs_per_hour: config.songs_per_hour, songs_per_day: config.songs_per_day, song_seconds: config.song_seconds, keep_days: config.keep_days },
    };
  }

  // ---- stations ----

  require(principal: Principal, id: string): StationRow {
    const row = RADIO_STATION_ID_RE.test(id) ? this.store.get(id) : null;
    if (!row || (row.owner !== identityOf(principal).owner && !isAdmin(principal))) throw notFound('no such station');
    return row;
  }

  list(principal: Principal): RadioStation[] {
    return this.store.list(identityOf(principal).owner).map((row) => this.view(principal, row));
  }

  create(principal: Principal, body: unknown): RadioStation {
    const input = RadioStationInputSchema.parse(body ?? {});
    const identity = identityOf(principal);
    if (this.store.count(identity.owner) >= this.options.config().max_stations) throw new ApiError(409, 'conflict', `You already have ${this.options.config().max_stations} stations, the most this server allows: delete one first`);
    const at = this.now();
    const row: StationRow = { ...input, id: `rad_${randomId(16)}`, owner: identity.owner, key_id: identity.key_id, user_id: identity.user_id, jingle_job: null, created_at: at, updated_at: at };
    this.store.insert(row);
    return this.view(principal, row);
  }

  update(principal: Principal, row: StationRow, body: unknown): RadioStation {
    // A merge patch over the stored station, validated as a whole (so a field left out keeps its value, not its default).
    const patch = isRecord(body) ? body : {};
    const input = RadioStationInputSchema.parse({ name: row.name, style: row.style, vocals: row.vocals, new_share: row.new_share, jingle: row.jingle, color: row.color, ...patch, host: { ...row.host, ...(isRecord(patch.host) ? patch.host : {}) } });
    const styleChanged = input.style !== row.style;
    const next: StationRow = { ...row, ...input, updated_at: this.now() };
    // A new sound: the queued songs were picked for the old one, and the jingle was made for it.
    if (styleChanged) {
      next.jingle_job = null;
      const live = this.live.get(row.id);
      if (live) live.next = [];
    }
    this.store.save(next);
    return this.view(principal, next);
  }

  remove(row: StationRow): void {
    this.live.delete(row.id);
    this.store.remove(row.id);
  }

  view(principal: Principal, row: StationRow): RadioStation {
    const votes = this.store.votes(row.id);
    const liked = [...votes].filter(([, vote]) => vote === 'up').map(([id]) => id);
    const live = this.live.get(row.id);
    return {
      id: row.id, name: row.name, style: row.style, vocals: row.vocals, new_share: row.new_share, jingle: row.jingle, host: row.host, color: row.color,
      taste: this.taste(row, liked),
      likes: liked.length,
      dislikes: votes.size - liked.length,
      plays: this.store.playCount(row.id),
      on_air: !!live && this.now() - live.lastSeen <= this.options.config().idle_after_s,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  private taste(row: StationRow, likedIds: string[]): string {
    const jobs = this.options.generators()?.jobs;
    if (!jobs || likedIds.length === 0) return '';
    const texts = likedIds.slice(0, 60).flatMap((id) => {
      const record = jobs.get(id);
      return record ? [str(record.params.public.prompt)] : [];
    });
    return tasteOf(texts, row.style);
  }

  // ---- the Library as this station sees it ----

  private songs(principal: Principal): JobRecord[] {
    const jobs = this.options.generators()?.jobs;
    if (!jobs) return [];
    return jobs.list({ principal, kinds: ['music'], state: 'succeeded', owner: 'me', limit: 800, offset: 0 }).jobs.filter((record) => !!jobs.file(record, 'audio.wav'));
  }

  private tagsOf(ids: string[]): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (let i = 0; i < ids.length; i += 400) {
      const chunk = ids.slice(i, i + 400);
      for (const row of this.ctx.db.all<{ job_id: string; tag: string }>(`SELECT job_id, tag FROM media_tags WHERE job_id IN (${chunk.map(() => '?').join(',')})`, ...chunk)) {
        out.set(row.job_id, [...(out.get(row.job_id) ?? []), row.tag]);
      }
    }
    return out;
  }

  private songTitle(record: JobRecord): string {
    return str(record.params.meta.name) || str(record.params.public.prompt).split(',')[0]?.trim().slice(0, 60) || 'Untitled song';
  }

  private isStationSong(record: JobRecord, stationId: string): boolean {
    const radio = record.params.meta.radio as { station?: unknown } | undefined;
    return !!radio && radio.station === stationId;
  }

  private candidates(principal: Principal, row: StationRow): { records: Map<string, JobRecord>; candidates: RadioCandidate[] } {
    const records = this.songs(principal);
    const tags = this.tagsOf(records.map((record) => record.id));
    const votes = this.store.votes(row.id);
    const plays = this.store.plays(row.id);
    const at = this.now();
    const candidates = records.map((record): RadioCandidate => {
      const played = plays.get(record.id);
      return {
        job_id: record.id,
        text: [this.songTitle(record), str(record.params.public.prompt), ...(tags.get(record.id) ?? [])].join(', '),
        favorite: record.params.meta.favorite === true,
        vote: votes.get(record.id) ?? null,
        station_made: this.isStationSong(record, row.id),
        last_played_ago_s: played ? Math.max(0, at - played.last) : null,
        plays: played?.plays ?? 0,
        created_at: record.createdAt,
      };
    });
    return { records: new Map(records.map((record) => [record.id, record])), candidates };
  }

  // ---- the queue ----

  private liveOf(row: StationRow): Live {
    const at = this.now();
    let live = this.live.get(row.id);
    // A station nobody listened to for a while starts a new session: a fresh queue, no stale host lines.
    if (!live || at - live.touched > Math.max(this.options.config().idle_after_s, 600)) {
      live = { lastSeen: live ? live.lastSeen : 0, touched: at, now: null, next: [], sinceBreak: 0, lastSong: null, requests: live?.requests ?? new Set(), composing: false, mentioned: live?.mentioned ?? new Set(), lastBreakAt: at };
      this.live.set(row.id, live);
    }
    live.touched = at;
    return live;
  }

  private songEntry(record: JobRecord, row: StationRow, origin?: RadioItem['origin']): Entry {
    const requested = str((record.params.meta.radio as { request?: unknown } | undefined)?.request) !== '';
    return {
      id: `itm_${randomId(12)}`, type: 'song', jobId: record.id, origin: origin ?? (this.isStationSong(record, row.id) ? (requested ? 'request' : 'new') : 'library'), state: 'ready',
      title: this.songTitle(record), style: str(record.params.public.prompt), text: null, preparing: false, mp3: null, warmed: false,
    };
  }

  /** Top the queue up: requested songs that are done, then songs by rank, with the host's breaks between them. */
  private fill(principal: Principal, row: StationRow, live: Live): { matches: number; widened: boolean } {
    const jobs = this.options.generators()?.jobs ?? null;
    const { records, candidates } = this.candidates(principal, row);
    live.next = live.next.filter((entry) => entry.state !== 'failed' && (entry.type === 'break' || (entry.jobId !== null && records.has(entry.jobId))));
    if (jobs) {
      for (const id of [...live.requests]) {
        const record = jobs.get(id);
        if (!record || record.state === 'failed' || record.state === 'cancelled') live.requests.delete(id);
        else if (record.state === 'succeeded') {
          live.requests.delete(id);
          if (!live.next.some((entry) => entry.jobId === id) && live.now?.jobId !== id) live.next.unshift(this.songEntry(record, row, 'request'));
        }
      }
    }
    const { ranked, widened, matches } = rankCandidates(row.style, candidates, this.rand);
    const queued = new Set([live.now?.jobId, ...live.next.map((entry) => entry.jobId)].filter(Boolean) as string[]);
    const speaks = row.host.enabled && this.canSpeak() && principalAllows(principal, 'voice');
    const songsQueued = (): number => live.next.filter((entry) => entry.type === 'song').length;
    while (songsQueued() < BUFFER_SONGS) {
      const free = ranked.filter((c) => !queued.has(c.job_id));
      if (free.length === 0) break;
      const fresh = free.find((c) => c.station_made && c.last_played_ago_s === null);
      const others = free.filter((c) => c !== fresh);
      const pick = fresh && (others.length === 0 || this.rand() < Math.max(row.new_share, 0.05)) ? fresh : (others[0] ?? free[0]);
      if (!pick) break;
      const record = records.get(pick.job_id);
      if (!record) break;
      queued.add(pick.job_id);
      if (speaks && live.sinceBreak >= row.host.every && live.next[live.next.length - 1]?.type !== 'break') {
        live.next.push({ id: `itm_${randomId(12)}`, type: 'break', jobId: null, origin: 'host', state: 'waiting', title: `Host break · ${row.host.name}`, style: '', text: null, preparing: false, mp3: null, warmed: false });
        live.sinceBreak = 0;
      }
      live.next.push(this.songEntry(record, row));
      live.sinceBreak += 1;
    }
    // The host's line is written when its break is close, so the time it says is right.
    live.next.forEach((entry, index) => {
      if (entry.type !== 'break' || entry.preparing || entry.state !== 'waiting' || index > 1) return;
      const before = index === 0 ? live.now : live.next[index - 1];
      const after = live.next[index + 1];
      entry.preparing = true;
      this.track(this.prepareBreak(principal, row, live, entry, before?.type === 'song' ? before : null, after?.type === 'song' ? after : null));
    });
    for (const entry of live.next.slice(0, 2)) if (entry.type === 'song') this.warm(principal, entry);
    if (live.now?.type === 'song') this.warm(principal, live.now);
    return { matches, widened };
  }

  /** Make the mp3 of a queued song ahead of time (a CPU job); until it exists the player gets the WAV. */
  private warm(principal: Principal, entry: Entry): void {
    if (entry.warmed || !entry.jobId) return;
    const api = this.options.generators()?.api;
    if (!api || !principalAllows(principal, 'sound')) return;
    entry.warmed = true;
    const jobId = entry.jobId;
    this.track(
      api.inProcessAudio({ principal, cls: api.jobs.classFor(principal, 'batch') }, principal, jobId, 'mp3')
        .then((path) => {
          entry.mp3 = path;
        })
        // One try per entry: a song whose export fails keeps playing as WAV.
        .catch(() => undefined),
    );
  }

  private async prepareBreak(principal: Principal, row: StationRow, live: Live, entry: Entry, before: Entry | null, after: Entry | null): Promise<void> {
    try {
      const api = this.api();
      const zone = systemTimeZone();
      const local = zonedParts(this.now() * 1000, zone);
      const facts: HostFacts = {
        station: row.name,
        host: row.host.name || 'your host',
        previous: before?.title ?? live.lastSong,
        upcoming: after?.title ?? null,
        upcoming_new: after?.origin === 'new' || after?.origin === 'request',
        time: row.host.say_time ? spokenTime(local.hour, local.minute) : null,
        news: row.host.mention_activity ? this.news(principal, live) : null,
      };
      let text = '';
      if (this.options.config().host_llm && principalAllows(principal, 'llm')) {
        try {
          text = cleanSpoken(await this.askLlm(principal, hostMessages(facts), 160));
        } catch (error) {
          this.ctx.log.debug({ error: errorMessage(error) }, 'radio: the language model did not write the host line; using a built-in one');
        }
      }
      if (text.length < 12) text = hostLine(facts, this.rand);
      entry.text = text;
      const caller = { principal, cls: api.jobs.classFor(principal, 'batch') };
      let voice = row.host.voice || VOICE_FALLBACK;
      let resolved = null;
      try {
        resolved = api.voices?.resolve(principal, voice) ?? null;
      } catch {
        voice = VOICE_FALLBACK;
      }
      const job = api.gen.speech(caller, { input: text, voice, response_format: 'mp3' }, api.config().voice_model, api.voiceCompanion(), resolved, {
        engineModels: api.config().voice_engines,
        meta: { hidden: true, radio: { station: row.id, kind: 'break' }, name: `${row.name}: host break` },
      });
      entry.jobId = job.id;
      if (row.jingle && !row.jingle_job && this.canJingle() && principalAllows(principal, 'sound')) this.makeJingle(principal, row);
      const done = await api.jobs.wait(job.id, 300_000);
      if (done.state !== 'succeeded') throw new Error(done.error?.message ?? 'the host line could not be spoken');
      entry.state = 'ready';
      live.lastBreakAt = this.now();
    } catch (error) {
      entry.state = 'failed';
      this.ctx.log.info({ station: row.id, error: errorMessage(error) }, 'radio: a host break was dropped');
    } finally {
      entry.preparing = false;
    }
  }

  /** One station jingle (Stable Audio, 4 s, batch class), made once and kept. */
  private makeJingle(principal: Principal, row: StationRow): void {
    try {
      const api = this.api();
      const [record] = api.gen.sounds({ principal, cls: api.jobs.classFor(principal, 'batch') }, { prompt: `short radio station jingle sting, ${row.style}`.slice(0, 590), engine: 'sa3', seconds: 4, name: `${row.name}: jingle` });
      if (!record) return;
      api.jobs.patchMeta(record, { hidden: true, keep: true, radio: { station: row.id, kind: 'jingle' } });
      const current = this.store.get(row.id);
      if (current) this.store.save({ ...current, jingle_job: record.id });
      row.jingle_job = record.id;
    } catch (error) {
      this.ctx.log.debug({ error: errorMessage(error) }, 'radio: no jingle');
    }
  }

  /** One finished long job of the owner the host has not mentioned yet (never incognito work: that has no row). */
  private news(principal: Principal, live: Live): string | null {
    const jobs = this.options.generators()?.jobs;
    if (!jobs) return null;
    const mine = mineSql(jobs.mineOf(principal));
    const since = Math.max(live.lastBreakAt - 60, this.now() - 6 * 3600);
    const rows = this.ctx.db.all<{ id: string; kind: string; name: string | null }>(
      `SELECT id, kind, json_extract(params, '$.meta.name') AS name FROM jobs WHERE ${mine.sql} AND state = 'succeeded' AND kind IN ('video','3d','train','avatar') AND COALESCE(json_extract(params, '$.meta.hidden'), 0) != 1 AND finished_at >= ? ORDER BY finished_at DESC LIMIT 5`,
      ...mine.args, since,
    );
    const row = rows.find((r) => !live.mentioned.has(r.id));
    if (!row) return null;
    live.mentioned.add(row.id);
    const what = { video: 'video', '3d': '3D model', train: 'training run', avatar: 'avatar video' }[row.kind] ?? 'job';
    return `By the way, your ${what}${row.name ? ` ${row.name}` : ''} has finished`;
  }

  private async askLlm(principal: Principal, messages: { role: string; content: string }[], maxTokens: number): Promise<string> {
    if (this.options.test?.llm) return this.options.test.llm(principal, messages, maxTokens);
    const admission = this.ctx.llm.admit(principal, undefined, 'batch');
    const result = await this.ctx.llm.runJson({
      admission,
      requestId: `req_rad${randomId(17)}`,
      route: '/api/radio',
      kind: 'chat',
      body: { model: admission.model.id, messages, max_tokens: maxTokens, temperature: 0.8, chat_template_kwargs: { enable_thinking: false } },
      clientIp: null,
      signal: AbortSignal.timeout(60_000),
    });
    const content = (result.body as { choices?: { message?: { content?: unknown } }[] }).choices?.[0]?.message?.content;
    return typeof content === 'string' ? content : '';
  }

  // ---- composing ----

  private composingJobs(row: StationRow): JobRecord[] {
    const jobs = this.options.generators()?.jobs;
    if (!jobs) return [];
    return jobs.activeJobs().map((active) => active.record).filter((record) => record.kind === 'music' && this.isStationSong(record, row.id));
  }

  /** Why nothing is composed now; null when a song may start. */
  private composeBlock(principal: Principal, row: StationRow, request: boolean): string | null {
    const config = this.options.config();
    const cannot = this.canCompose();
    if (cannot) return cannot;
    if (!principalAllows(principal, 'sound')) return 'Your account may not make music (no sound scope).';
    const at = this.now();
    if (config.songs_per_hour === 0 || this.store.composedSince(row.owner, at - 3600) >= config.songs_per_hour) return `The limit of ${config.songs_per_hour} new songs an hour is reached; the station plays from your Library meanwhile.`;
    if (config.songs_per_day === 0 || this.store.composedSince(row.owner, at - 86_400) >= config.songs_per_day) return `The limit of ${config.songs_per_day} new songs a day is reached; the station plays from your Library meanwhile.`;
    if (!request && row.new_share <= 0) return 'This station plays Library songs only (new music is set to none).';
    return null;
  }

  private maybeCompose(principal: Principal, row: StationRow, live: Live): string | null {
    const block = this.composeBlock(principal, row, false);
    if (block) return block;
    if (live.composing || this.composingJobs(row).length > 0) return null;
    const plays = this.store.plays(row.id);
    const unheard = this.songs(principal).filter((record) => this.isStationSong(record, row.id) && !plays.has(record.id)).length;
    if (unheard >= FRESH_STOCK) return null;
    live.composing = true;
    this.track(this.compose(principal, row, '').finally(() => (live.composing = false)));
    return null;
  }

  /** Start one new song for the station at batch priority. Returns the job. */
  async compose(principal: Principal, row: StationRow, request: string): Promise<JobRecord> {
    const api = this.api();
    const config = this.options.config();
    const liked = [...this.store.votes(row.id)].filter(([, vote]) => vote === 'up').map(([id]) => id);
    const used = this.store.composedOf(row.id).map((song) => song.title);
    const brief = composeBrief({ style: row.style, vocals: row.vocals, taste: this.taste(row, liked) }, used, this.rand, request);
    let lyrics = '';
    let title = brief.title;
    let prompt = brief.prompt;
    // A sung song needs lyrics, and those need the language model. `mixed` stations sing about every other new song.
    const sing = row.vocals === 'songs' || (row.vocals === 'mixed' && this.rand() < 0.5);
    if (sing && config.host_llm && principalAllows(principal, 'llm')) {
      try {
        const answer = parseLyrics(await this.askLlm(principal, lyricsMessages({ idea: request || `A song for the radio station "${row.name}". Pick a small, concrete subject that suits its mood.`, style: brief.prompt, draft: '', language: 'English', length: 'normal' }), 1500));
        if (answer.lyrics.length > 40) {
          lyrics = answer.lyrics;
          if (answer.title && !used.some((t) => t.toLowerCase() === answer.title.toLowerCase())) title = answer.title;
          if (answer.style) prompt = `${brief.prompt}, ${answer.style}`.slice(0, 900);
        }
      } catch (error) {
        this.ctx.log.debug({ error: errorMessage(error) }, 'radio: no lyrics from the language model; composing an instrumental');
      }
    }
    if (this.stopped) throw new Error('the server is stopping');
    const caller = { principal, cls: api.jobs.classFor(principal, 'batch') };
    const body = { prompt, lyrics, instrumental: lyrics === '', seconds: Math.min(config.song_seconds, MUSIC_ENGINES.ace.max_seconds), quality: config.song_quality, name: title };
    const records = api.gen.music(caller, body, { engine: 'ace', variations: 1, meta: { radio: { station: row.id, station_name: row.name, ...(request ? { request: request.slice(0, 200) } : {}) } } });
    const record = records[0];
    if (!record) throw new Error('no song job was made');
    api.covers?.afterSongs(caller, records, body);
    this.store.addComposed(record.id, row.id, row.owner, title, request.slice(0, 200), this.now());
    this.ctx.audit.record({ action: 'radio.compose', actor: principal, target: record.id, detail: { station: row.id, request: request !== '' } });
    return record;
  }

  async request(principal: Principal, row: StationRow, body: unknown): Promise<RadioQueue> {
    const text = typeof (body as { text?: unknown } | null)?.text === 'string' ? (body as { text: string }).text.trim() : '';
    if (text.length < 2 || text.length > 200) throw new ApiError(422, 'invalid_request', 'text must say what you would like to hear, in 2 to 200 characters', { param: 'text' });
    const block = this.composeBlock(principal, row, true);
    if (block) throw new ApiError(409, 'conflict', block);
    const live = this.liveOf(row);
    const record = await this.compose(principal, row, text);
    live.requests.add(record.id);
    return this.queue(principal, row, true);
  }

  // ---- the player's calls ----

  private item(row: StationRow, entry: Entry, votes: Map<string, 'up' | 'down'>, records?: Map<string, JobRecord>): RadioItem {
    const jobs = this.options.generators()?.jobs;
    const record = entry.jobId ? (records?.get(entry.jobId) ?? jobs?.get(entry.jobId) ?? null) : null;
    const ago = record ? Math.max(0, this.now() - (record.finishedAt ?? record.createdAt)) : 0;
    const agoWords = ago < 90 ? 'a moment ago' : ago < 5400 ? `${Math.round(ago / 60)} minutes ago` : ago < 172_800 ? `${Math.round(ago / 3600)} hours ago` : `${Math.round(ago / 86_400)} days ago`;
    const vote = entry.jobId ? (votes.get(entry.jobId) ?? null) : null;
    let subtitle = '';
    if (entry.type === 'break') subtitle = entry.state === 'ready' ? 'ready' : 'the host is getting ready';
    else if (entry.origin === 'library') subtitle = `from your Library${vote === 'up' ? ' · liked' : record?.params.meta.favorite === true ? ' · favourite' : ''}`;
    else subtitle = `${entry.origin === 'request' ? 'Your request' : 'New song'} · composed ${agoWords} · ACE-Step`;
    const duration = record ? Number(record.params.result.duration_s ?? record.params.result.duration ?? record.params.result.seconds ?? record.params.public.seconds) : NaN;
    return {
      id: entry.id, type: entry.type, state: entry.state, job_id: entry.jobId, title: entry.title, subtitle, style: entry.style, origin: entry.origin,
      audio_url: entry.state !== 'ready' || !entry.jobId ? null : entry.type === 'song' ? `/api/radio/stations/${row.id}/songs/${entry.jobId}/audio` : `/api/radio/stations/${row.id}/breaks/${entry.jobId}/audio`,
      jingle_url: entry.type === 'break' && row.jingle && this.jingleFile(row) ? `/api/radio/stations/${row.id}/jingle` : null,
      cover_url: entry.type === 'song' && entry.jobId ? `/v1/music/${entry.jobId}/cover` : null,
      duration_s: Number.isFinite(duration) && duration > 0 ? duration : null,
      progress: entry.state === 'ready' ? 1 : 0,
      text: entry.text,
      vote,
    };
  }

  /** The state of a station's queue. `listening` marks the station on air (the player's check-in). */
  queue(principal: Principal, row: StationRow, listening: boolean): RadioQueue {
    const live = this.liveOf(row);
    if (listening) live.lastSeen = this.now();
    const onAir = this.now() - live.lastSeen <= this.options.config().idle_after_s;
    const { matches, widened } = this.fill(principal, row, live);
    if (!live.now) this.advance(row, live);
    const note = onAir ? this.maybeCompose(principal, row, live) : this.composeBlock(principal, row, false);
    const votes = this.store.votes(row.id);
    const inQueue = new Set(live.next.map((entry) => entry.jobId));
    const composing = this.composingJobs(row).filter((record) => !inQueue.has(record.id)).map((record): RadioItem => {
      const request = str((record.params.meta.radio as { request?: unknown } | undefined)?.request);
      return {
        id: `job_${record.id}`, type: 'song', state: 'composing', job_id: record.id, title: request ? `New song: "${request}"` : this.songTitle(record),
        subtitle: record.state === 'running' ? `composing ${Math.round(record.progress * 100)}%` : 'waiting for a free GPU (low priority)', style: str(record.params.public.prompt), origin: request ? 'request' : 'new',
        audio_url: null, jingle_url: null, cover_url: null, duration_s: Number(record.params.public.seconds) || null, progress: record.progress, text: null, vote: null,
      };
    });
    return {
      station: this.view(principal, row),
      now: live.now ? this.item(row, live.now, votes) : null,
      next: live.next.map((entry) => this.item(row, entry, votes)),
      composing,
      compose_note: note,
      library_matches: matches,
      widened,
    };
  }

  /** Move the first playable entry of the queue into "now". Breaks that are not ready are dropped: never a gap. */
  private advance(row: StationRow, live: Live): void {
    live.now = null;
    while (live.next.length) {
      const entry = live.next.shift() as Entry;
      if (entry.type === 'break' && entry.state !== 'ready') continue;
      live.now = entry;
      return;
    }
  }

  /** The player finished (or skipped) `item_id`: record the play and move on. A stale id changes nothing. */
  next(principal: Principal, row: StationRow, body: unknown): RadioQueue {
    const input = (body ?? {}) as { item_id?: unknown; reason?: unknown };
    const live = this.liveOf(row);
    live.lastSeen = this.now();
    if (live.now && input.item_id === live.now.id) {
      if (live.now.type === 'song' && live.now.jobId) {
        this.store.addPlay(row.id, live.now.jobId, this.now(), input.reason === 'skip');
        live.lastSong = live.now.title;
      }
      this.advance(row, live);
    }
    return this.queue(principal, row, true);
  }

  vote(principal: Principal, row: StationRow, body: unknown): RadioQueue {
    const input = (body ?? {}) as { job_id?: unknown; vote?: unknown };
    if (input.vote !== 'up' && input.vote !== 'down' && input.vote !== null) throw new ApiError(422, 'invalid_request', 'vote must be "up", "down" or null', { param: 'vote' });
    const jobs = this.options.generators()?.jobs;
    const record = jobs && typeof input.job_id === 'string' ? jobs.get(input.job_id) : null;
    if (!jobs || !record || record.kind !== 'music' || !jobs.visible(principal, record)) throw notFound('no such song');
    this.store.setVote(row.id, record.id, input.vote, this.now());
    // Likes become a Library tag, so liked radio songs are easy to find there.
    if (input.vote === 'up') this.ctx.db.run('INSERT OR IGNORE INTO media_tags (job_id, tag) VALUES (?, ?)', record.id, 'radio-liked');
    else if (!this.store.likedAnywhere(record.id)) this.ctx.db.run("DELETE FROM media_tags WHERE job_id = ? AND tag = 'radio-liked'", record.id);
    const live = this.liveOf(row);
    if (input.vote === 'down') live.next = live.next.filter((entry) => entry.jobId !== record.id);
    return this.queue(principal, row, false);
  }

  // ---- audio ----

  songFile(principal: Principal, row: StationRow, jobId: string): { path: string; mime: string } {
    const jobs = this.options.generators()?.jobs;
    const record = jobs?.get(jobId);
    if (!jobs || !record || record.kind !== 'music' || !jobs.visible(principal, record)) throw notFound('no such song');
    const live = this.live.get(row.id);
    const entry = live ? [live.now, ...live.next].find((e) => e?.jobId === jobId) : null;
    if (entry?.mp3) return { path: entry.mp3, mime: 'audio/mpeg' };
    const wav = jobs.file(record, 'audio.wav');
    if (!wav) throw notFound('this song has no audio');
    return { path: wav, mime: 'audio/wav' };
  }

  breakFile(principal: Principal, row: StationRow, jobId: string): string {
    const jobs = this.options.generators()?.jobs;
    const record = jobs?.get(jobId);
    const radio = record?.params.meta.radio as { station?: unknown; kind?: unknown } | undefined;
    if (!jobs || !record || record.kind !== 'voice' || radio?.station !== row.id || radio.kind !== 'break' || !jobs.visible(principal, record)) throw notFound('no such host break');
    const file = jobs.file(record, 'speech.mp3') ?? record.outputs.map((name) => jobs.file(record, name)).find(Boolean);
    if (record.state !== 'succeeded' || !file) throw new ApiError(409, 'conflict', 'the host is not ready yet');
    return file;
  }

  jingleFile(row: StationRow): string | null {
    const jobs = this.options.generators()?.jobs;
    const record = row.jingle_job ? jobs?.get(row.jingle_job) : null;
    if (!jobs || !record || record.state !== 'succeeded') return null;
    return jobs.file(record, 'audio.wav');
  }

  // ---- housekeeping ----

  /**
   * Delete songs the radio composed more than `radio.keep_days` ago that nobody kept: not liked on any station, not a
   * favourite, not tagged, not in a collection, not the source of another job. Returns how many went.
   */
  expire(): number {
    const days = this.options.config().keep_days;
    const jobs = this.options.generators()?.jobs;
    if (!jobs) return 0;
    const at = this.now();
    let removed = 0;
    if (days > 0) {
      for (const song of this.store.composedBefore(at - days * 86_400)) {
        const record = jobs.get(song.job_id);
        if (!record) {
          this.store.forgetComposed(song.job_id);
          continue;
        }
        if (jobs.isActive(record.id) || record.params.meta.favorite === true || this.store.likedAnywhere(record.id)) continue;
        if (this.ctx.db.get('SELECT 1 AS x FROM media_tags WHERE job_id = ? LIMIT 1', record.id) || this.ctx.db.get('SELECT 1 AS x FROM media_collection_items WHERE job_id = ? LIMIT 1', record.id)) continue;
        if (this.ctx.db.get("SELECT 1 AS x FROM jobs WHERE json_extract(params, '$.meta.parent_id') = ? AND COALESCE(json_extract(params, '$.meta.hidden'), 0) != 1 LIMIT 1", record.id)) continue;
        // Still in the queue of a station somebody is listening to: not now.
        if ([...this.live.values()].some((live) => at - live.lastSeen <= this.options.config().idle_after_s && (live.now?.jobId === record.id || live.next.some((entry) => entry.jobId === record.id)))) continue;
        try {
          jobs.remove(record);
          this.store.forgetComposed(song.job_id);
          removed += 1;
        } catch (error) {
          this.ctx.log.debug({ job: record.id, error: errorMessage(error) }, 'radio: could not delete an expired song');
        }
      }
    }
    if (removed) this.ctx.log.info({ removed }, 'radio: deleted composed songs nobody kept');
    return removed;
  }
}
