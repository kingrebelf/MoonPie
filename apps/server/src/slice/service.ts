import { readFileSync, statSync } from 'node:fs';
import {
  ChannelsConfigSchema, SLICE_SECTIONS, SliceSettingsSchema, cleanSpoken, capWords, isValidTimeZone, nextSliceTime, sliceHeadline, sliceLines, sliceMessageText,
  sliceMessages, sliceScript, systemTimeZone, type SliceConfig, type SliceEdition, type SliceFacts, type SliceInfo, type SliceLine, type SliceSettings,
} from '@moonpie/shared';
import { isAdmin, principalAllows, type Principal } from '../auth/principal.js';
import { channelHooks, type ChannelNotification } from '../channels/hooks.js';
import type { AppContext } from '../context.js';
import type { GeneratorsExtension } from '../generators/index.js';
import type { JobRecord } from '../generators/jobs.js';
import { ApiError, notFound } from '../http/errors.js';
import type { RouteContext } from '../http/registry.js';
import { randomId } from '../util/crypto.js';
import { errorMessage, isRecord, nowS } from '../util/misc.js';
import { allowedSections, gatherFacts } from './facts.js';
import type { EditionRow, SettingsRow, SliceStore } from './store.js';

export interface SliceServiceOptions {
  ctx: AppContext;
  store: SliceStore;
  config: () => SliceConfig;
  generators: () => GeneratorsExtension | null;
  /** Test hooks. Never derived from request data. */
  test?: {
    now?: () => number;
    /** Milliseconds between ticks (default 20 s). */
    tickMs?: number;
    llm?: (principal: Principal, messages: { role: string; content: string }[], maxTokens: number) => Promise<string>;
    facts?: (owner: string, from: number, to: number) => SliceFacts | null;
  };
}

interface Identity {
  owner: string;
  key_id: string | null;
  user_id: string | null;
}

const EDITION_ID = /^slc_[A-Za-z0-9]{6,40}$/;
/** A briefing never looks further back than this, and a first one looks back a day. */
const MAX_WINDOW_S = 72 * 3600;
const FIRST_WINDOW_S = 24 * 3600;
/** The largest video sent into a chat as a file (Telegram bots stop at 50 MB); a larger one is linked. */
const MAX_CHAT_VIDEO_BYTES = 45 * 1024 * 1024;

function identityOf(principal: Principal): Identity {
  return principal.kind === 'key' ? { owner: `key:${principal.key.id}`, key_id: principal.key.id, user_id: null } : { owner: `user:${principal.user.id}`, key_id: null, user_id: principal.user.id };
}

/** Daily Slice: each owner's settings, the timer, making a briefing and sending it. Routes: `routes.ts`. */
export class SliceService {
  private timer: NodeJS.Timeout | null = null;
  private readonly working = new Map<string, Promise<void>>();
  private ticking = false;
  private stopped = false;

  constructor(private readonly options: SliceServiceOptions) {}

  private get ctx(): AppContext {
    return this.options.ctx;
  }
  private get store(): SliceStore {
    return this.options.store;
  }
  private now(): number {
    return this.options.test?.now?.() ?? nowS();
  }

  // ---- lifecycle ----

  start(): void {
    this.timer = setInterval(() => void this.tick(), this.options.test?.tickMs ?? 20_000);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    await Promise.race([Promise.allSettled([...this.working.values()]), new Promise((resolve) => setTimeout(resolve, 3000))]);
  }

  // ---- who and what ----

  /** The credential a briefing runs as, checked now. Throws when it is gone, disabled or expired. */
  principalFor(identity: Identity): Principal {
    const { ctx } = this;
    if (identity.key_id) {
      const key = ctx.keys.get(identity.key_id);
      if (!key || !key.enabled || (key.expires_at !== null && key.expires_at <= nowS()) || !ctx.keys.parentActive(key.created_by)) throw new ApiError(401, 'unauthorized', 'the API key this briefing belongs to is gone, disabled or expired');
      return { kind: 'key', key: ctx.keys.cap(key) };
    }
    const user = identity.user_id ? ctx.users.get(identity.user_id) : null;
    if (!user || user.disabled) throw new ApiError(401, 'unauthorized', 'the user this briefing belongs to no longer exists or is disabled');
    return { kind: 'session', user, sessionHash: '', csrf: '', expiresAt: 0 };
  }

  private zoneOf(settings: SliceSettings): string {
    return settings.timezone && isValidTimeZone(settings.timezone) ? settings.timezone : systemTimeZone();
  }

  private canSpeak(principal: Principal): boolean {
    const api = this.options.generators()?.api;
    if (!api || !principalAllows(principal, 'voice')) return false;
    const model = api.voiceCompanion() ?? api.config().voice_model;
    return api.pool.hasGenerator(model) && !api.pool.unhealthyReason(model);
  }

  private videoBlock(principal: Principal): string | null {
    const generators = this.options.generators();
    if (!this.options.config().allow_video) return 'The video format is turned off in Settings.';
    if (!generators?.api || !generators.avatarStudio) return 'The Avatar studio is not running on this server.';
    if (!principalAllows(principal, 'avatar')) return 'Your account may not use the Avatar studio (no avatar scope).';
    if (!generators.api.pool.hasGenerator('avatar-video')) return 'The Avatar studio\'s video model is not installed on this server.';
    if (!this.canSpeak(principal)) return 'A video needs the voice model, which is not available.';
    return null;
  }

  settingsOf(principal: Principal): { row: SettingsRow | null; settings: SliceSettings } {
    const row = this.store.settings(identityOf(principal).owner);
    return { row, settings: SliceSettingsSchema.parse(row?.settings ?? {}) };
  }

  async info(principal: Principal): Promise<SliceInfo> {
    const { row, settings } = this.settingsOf(principal);
    const generators = this.options.generators();
    const identity = identityOf(principal);
    let voices: { id: string; name: string }[] = [];
    if (this.canSpeak(principal) && generators?.api) {
      try {
        const listed = await generators.api.speechVoicesList(principal, 'batch');
        const rows = [...(Array.isArray(listed.library) ? (listed.library as unknown[]) : []), ...(Array.isArray(listed.data) ? (listed.data as unknown[]) : [])];
        voices = rows.flatMap((entry) => {
          const r = entry as { id?: unknown; name?: unknown; alias_of?: unknown };
          return typeof r.id === 'string' && !r.alias_of ? [{ id: r.id, name: typeof r.name === 'string' && r.name ? r.name : r.id }] : [];
        }).slice(0, 200);
      } catch {
        voices = [];
      }
    }
    const videoWhy = this.videoBlock(principal);
    let profiles: { id: string; name: string }[] = [];
    if (!videoWhy) {
      try {
        profiles = (generators?.avatarStudio?.list(principal) ?? []).map((profile) => ({ id: profile.id, name: profile.name }));
      } catch {
        profiles = [];
      }
    }
    const [kind, id] = identity.owner.split(':') as [string, string];
    const hasChats = this.ctx.db.get("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'channel_identities'") !== undefined;
    const linked = hasChats ? (this.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM channel_identities WHERE acts_kind = ? AND acts_id = ? AND enabled = 1 AND notify = 1 AND dm_chat_id IS NOT NULL', kind, id)?.n ?? 0) : 0;
    return {
      enabled: this.options.config().enabled,
      settings,
      next_at: row?.next_at ?? null,
      sections: allowedSections(principal),
      can_speak: this.canSpeak(principal),
      can_video: videoWhy === null,
      video_why_not: videoWhy,
      linked_chats: linked,
      email_ready: this.ctx.mailer.configured() && this.emailOf(identity) !== null,
      voices,
      avatar_profiles: profiles,
      server_timezone: systemTimeZone(),
    };
  }

  /** Change the caller's settings (a merge patch) and work out the next delivery time. */
  save(principal: Principal, body: unknown): { settings: SliceSettings; next_at: number | null } {
    // A merge patch over the stored settings, validated as a whole.
    const patch = isRecord(body) ? body : {};
    const current = this.settingsOf(principal).settings;
    const settings = SliceSettingsSchema.parse({ ...current, ...patch, sections: { ...current.sections, ...(isRecord(patch.sections) ? patch.sections : {}) } });
    settings.days = [...new Set(settings.days)].sort((a, b) => a - b);
    if (settings.format === 'video') {
      const block = this.videoBlock(principal);
      if (block) throw new ApiError(422, 'invalid_request', block, { param: 'format' });
      if (!settings.avatar_profile) throw new ApiError(422, 'invalid_request', 'Choose the avatar profile that presents the video', { param: 'avatar_profile' });
      this.options.generators()?.avatarStudio?.profile(principal, settings.avatar_profile);
    }
    if (settings.enabled && settings.days.length === 0) throw new ApiError(422, 'invalid_request', 'Choose at least one day', { param: 'days' });
    const next = settings.enabled ? nextSliceTime(settings, this.zoneOf(settings), this.now() * 1000) : null;
    const identity = identityOf(principal);
    const next_at = next === null ? null : next / 1000;
    this.store.saveSettings({ ...identity, settings, next_at, updated_at: this.now() });
    return { settings, next_at };
  }

  // ---- the timer ----

  /** One pass: start briefings that are due, send the ones that are ready, follow videos. Never throws. */
  async tick(): Promise<void> {
    if (this.ticking || this.stopped || !this.options.config().enabled) return;
    this.ticking = true;
    try {
      const config = this.options.config();
      const at = this.now();
      // The longest lead any briefing can have: look that far ahead for slots, then check each one's own lead.
      for (const row of this.store.due(at + config.video_lead_min * 60)) {
        const slot = row.next_at as number;
        const settings = SliceSettingsSchema.parse(row.settings);
        const lead = settings.format === 'video' && config.allow_video ? config.video_lead_min * 60 : 0;
        if (at < slot - lead) continue;
        const following = settings.enabled ? nextSliceTime(settings, this.zoneOf(settings), Math.max(slot, at) * 1000) : null;
        if (!this.store.claim(row.owner, slot, following === null ? null : following / 1000)) continue;
        if (!settings.enabled) continue;
        if (at - slot > config.missed_grace_min * 60) {
          this.ctx.log.info({ owner: row.owner, due: slot }, 'daily slice: a briefing was missed while the server was off; skipped');
          continue;
        }
        this.begin(row, settings, { reason: 'scheduled', deliverAt: slot, send: true });
      }
      for (const edition of this.store.open()) {
        if (this.working.has(edition.id)) continue;
        if (edition.status === 'preparing') {
          // Nobody is working on it (a restart): give it up rather than send half a briefing late.
          this.store.save({ ...edition, status: 'failed', error: 'the server restarted while this briefing was being made' });
          continue;
        }
        let current = edition;
        if (current.video_state === 'rendering') current = this.followVideo(current);
        if (current.status === 'ready' && current.send && current.delivered_at === null && at >= current.deliver_at) {
          const work = this.deliver(current).catch((error: unknown) => this.ctx.log.warn({ edition: current.id, error: errorMessage(error) }, 'daily slice: delivery failed')).finally(() => this.working.delete(current.id));
          this.working.set(current.id, work);
        }
      }
    } catch (error) {
      this.ctx.log.warn({ error: errorMessage(error) }, 'daily slice: tick failed');
    } finally {
      this.ticking = false;
    }
  }

  private followVideo(edition: EditionRow): EditionRow {
    const jobs = this.options.generators()?.jobs;
    const record = edition.video_job ? jobs?.get(edition.video_job) : null;
    if (record && (record.state === 'queued' || record.state === 'loading' || record.state === 'running')) return edition;
    const next: EditionRow = { ...edition, video_state: record?.state === 'succeeded' ? 'ready' : 'failed' };
    this.store.save(next);
    return next;
  }

  // ---- making an edition ----

  private begin(identity: Identity, settings: SliceSettings, how: { reason: 'scheduled' | 'manual'; deliverAt: number; send: boolean }): EditionRow {
    const at = this.now();
    const last = this.store.lastWindowEnd(identity.owner);
    const from = Math.max(last ?? at - FIRST_WINDOW_S, at - MAX_WINDOW_S);
    const edition: EditionRow = {
      id: `slc_${randomId(16)}`, owner: identity.owner, key_id: identity.key_id, user_id: identity.user_id, created_at: at, deliver_at: how.deliverAt, window_from: how.reason === 'manual' ? Math.min(from, at - 3600) : from, window_to: at,
      reason: how.reason, status: 'preparing', format: settings.format, host_name: settings.host_name || 'your host', headline: '', lines: [], script: '', audio_job: null, video_job: null, video_state: 'none',
      send: how.send, delivery: {}, delivered_at: null, error: null,
    };
    this.store.insert(edition);
    const work = this.produce(edition, settings)
      .catch((error: unknown) => {
        const current = this.store.get(edition.id);
        if (current) this.store.save({ ...current, status: 'failed', error: errorMessage(error).slice(0, 500) });
        this.ctx.log.warn({ edition: edition.id, error: errorMessage(error) }, 'daily slice: a briefing could not be made');
      })
      .finally(() => {
        this.working.delete(edition.id);
        this.prune(identity.owner);
      });
    this.working.set(edition.id, work);
    return edition;
  }

  /** The rundown for `principal` over a window, without making anything (the page's preview). */
  preview(principal: Principal): { lines: SliceLine[]; headline: string; script: string; window_from: number; window_to: number } {
    const { settings } = this.settingsOf(principal);
    const identity = identityOf(principal);
    const at = this.now();
    const from = Math.max(this.store.lastWindowEnd(identity.owner) ?? at - FIRST_WINDOW_S, at - MAX_WINDOW_S);
    const lines = this.linesFor(principal, identity, settings, from, at);
    return { lines, headline: sliceHeadline(lines), script: sliceScript(lines, settings.host_name || 'your host', at * 1000, this.zoneOf(settings), this.options.config().max_words), window_from: from, window_to: at };
  }

  private linesFor(principal: Principal, identity: Identity, settings: SliceSettings, from: number, to: number): SliceLine[] {
    const jobs = this.options.generators()?.jobs;
    const mine = jobs ? jobs.mineOf(principal) : { userId: identity.user_id, keyIds: identity.key_id ? [identity.key_id] : [], unowned: false };
    const sections = Object.fromEntries(SLICE_SECTIONS.map((section) => [section, settings.sections[section]])) as Record<(typeof SLICE_SECTIONS)[number], boolean>;
    const facts = this.options.test?.facts?.(identity.owner, from, to) ?? gatherFacts({ ctx: this.ctx, principal, owner: identity.owner, mine, from, to, sections });
    return sliceLines(facts, this.zoneOf(settings));
  }

  private async produce(edition: EditionRow, settings: SliceSettings): Promise<void> {
    const config = this.options.config();
    const principal = this.principalFor(edition);
    const zone = this.zoneOf(settings);
    const lines = this.linesFor(principal, edition, settings, edition.window_from, edition.window_to);
    let script = '';
    if (config.use_llm && principalAllows(principal, 'llm')) {
      try {
        script = capWords(cleanSpoken(await this.askLlm(principal, sliceMessages(lines, edition.host_name, edition.deliver_at * 1000, zone, config.max_words), Math.ceil(config.max_words * 2)), 6000), config.max_words);
      } catch (error) {
        this.ctx.log.debug({ error: errorMessage(error) }, 'daily slice: the language model did not write the script; using the built-in wording');
      }
    }
    if (script.split(/\s+/).length < 12) script = sliceScript(lines, edition.host_name, edition.deliver_at * 1000, zone, config.max_words);
    let current: EditionRow = { ...edition, lines, headline: sliceHeadline(lines), script };
    this.store.save(current);

    if (edition.format !== 'text' && this.canSpeak(principal)) {
      const api = this.options.generators()?.api;
      if (api) {
        const caller = { principal, cls: api.jobs.classFor(principal, 'batch') };
        let voice = settings.voice || 'af_heart';
        let resolved = null;
        try {
          resolved = api.voices?.resolve(principal, voice) ?? null;
        } catch {
          voice = 'af_heart';
        }
        // Hidden (not in the Voice library) and kept until its edition goes.
        const job = api.gen.speech(caller, { input: script.slice(0, 4096), voice, response_format: 'mp3' }, api.config().voice_model, api.voiceCompanion(), resolved, {
          engineModels: api.config().voice_engines,
          meta: { hidden: true, keep: true, slice: { edition: edition.id }, name: 'Daily Slice' },
        });
        current = { ...current, audio_job: job.id };
        this.store.save(current);
        const done = await api.jobs.wait(job.id, 900_000);
        if (done.state !== 'succeeded') {
          // The text still goes out: a briefing without a voice beats no briefing.
          current = { ...current, audio_job: null, error: `the voice note could not be made: ${done.error?.message ?? 'speech failed'}`.slice(0, 500) };
          this.store.save(current);
        } else if (edition.format === 'video' && settings.avatar_profile && !this.videoBlock(principal)) {
          current = this.startVideo(principal, current, settings.avatar_profile, done);
        }
      }
    }
    this.store.save({ ...current, status: 'ready' });
    void this.tick();
  }

  /** The Avatar studio's talking video of the spoken briefing, at batch priority. A failure keeps the voice note. */
  private startVideo(principal: Principal, edition: EditionRow, profileId: string, speech: JobRecord): EditionRow {
    const generators = this.options.generators();
    try {
      const studio = generators?.avatarStudio;
      if (!studio || !generators?.jobs) throw new Error('the Avatar studio is not running');
      // The studio's own create call, as the owner, at batch priority: the same checks, quota and accounting as the page.
      const rc = { req: { body: { profile: profileId, audio_job: speech.id, name: 'Daily Slice' }, headers: { 'x-moonpie-priority': 'batch' } }, incognito: null } as unknown as RouteContext;
      const record = studio.createVideo(rc, principal);
      generators.jobs.patchMeta(record, { slice: { edition: edition.id } });
      const next: EditionRow = { ...edition, video_job: record.id, video_state: 'rendering' };
      this.store.save(next);
      return next;
    } catch (error) {
      const next: EditionRow = { ...edition, video_state: 'failed', error: `the video could not be started: ${errorMessage(error)}`.slice(0, 500) };
      this.store.save(next);
      return next;
    }
  }

  private async askLlm(principal: Principal, messages: { role: string; content: string }[], maxTokens: number): Promise<string> {
    if (this.options.test?.llm) return this.options.test.llm(principal, messages, maxTokens);
    const admission = this.ctx.llm.admit(principal, undefined, 'batch');
    const result = await this.ctx.llm.runJson({
      admission,
      requestId: `req_slc${randomId(17)}`,
      route: '/api/daily-slice',
      kind: 'chat',
      body: { model: admission.model.id, messages, max_tokens: maxTokens, temperature: 0.6, chat_template_kwargs: { enable_thinking: false } },
      clientIp: null,
      signal: AbortSignal.timeout(120_000),
    });
    const content = (result.body as { choices?: { message?: { content?: unknown } }[] }).choices?.[0]?.message?.content;
    return typeof content === 'string' ? content : '';
  }

  /** Make a briefing now. `send: false` keeps it on the page only. */
  runNow(principal: Principal, body: unknown): SliceEdition {
    const input = (body ?? {}) as { send?: unknown };
    const { settings } = this.settingsOf(principal);
    const identity = identityOf(principal);
    if (this.store.list(identity.owner, 5).some((edition) => edition.status === 'preparing')) throw new ApiError(409, 'conflict', 'A briefing is already being made: wait for it');
    return this.toApi(this.begin(identity, settings, { reason: 'manual', deliverAt: this.now(), send: input.send !== false }));
  }

  // ---- sending ----

  private absolute(path: string): string {
    const base = this.ctx.config.settings.mail.base_url.trim().replace(/\/+$/, '');
    return base ? `${base}${path}` : path;
  }

  private emailOf(identity: Identity): string | null {
    let userId = identity.user_id;
    if (!userId && identity.key_id) {
      const createdBy = this.ctx.keys.get(identity.key_id)?.created_by ?? '';
      userId = createdBy.startsWith('user:') ? createdBy.slice(5) : null;
    }
    const user = userId ? this.ctx.users.get(userId) : null;
    return user && !user.disabled ? user.email : null;
  }

  private async deliver(edition: EditionRow): Promise<void> {
    const settings = SliceSettingsSchema.parse(this.store.settings(edition.owner)?.settings ?? {});
    const jobs = this.options.generators()?.jobs;
    const results: Record<string, string> = {};
    const link = this.absolute(`/workflows/daily-slice?edition=${edition.id}`);
    const text = sliceMessageText(edition.lines, link);
    const title = `Daily Slice · ${edition.headline}`.slice(0, 180);

    if (settings.deliver_chat) {
      const files: NonNullable<ChannelNotification['files']> = [];
      try {
        const video = edition.video_state === 'ready' && edition.video_job ? jobs?.get(edition.video_job) : null;
        const videoFile = video && jobs ? jobs.file(video, 'video.mp4') : null;
        const audio = edition.audio_job ? jobs?.get(edition.audio_job) : null;
        const audioFile = audio && jobs && audio.state === 'succeeded' ? (jobs.file(audio, 'speech.mp3') ?? null) : null;
        if (videoFile && statSync(videoFile).size <= MAX_CHAT_VIDEO_BYTES) files.push({ kind: 'video', name: 'daily-slice.mp4', mime: 'video/mp4', data: readFileSync(videoFile), caption: 'Daily Slice' });
        else if (audioFile) files.push({ kind: 'voice', name: 'daily-slice.mp3', mime: 'audio/mpeg', data: readFileSync(audioFile), caption: 'Daily Slice' });
      } catch (error) {
        this.ctx.log.debug({ error: errorMessage(error) }, 'daily slice: could not attach the recording');
      }
      const late = edition.format === 'video' && edition.video_state === 'rendering' ? '\n\nThe video is still rendering; it will be on the page when it is done.' : '';
      try {
        const message: ChannelNotification = { title, text: `${text}${late}`, level: 'info', files };
        const hooks = channelHooks(this.ctx);
        let sent = await hooks.notify(edition.owner, message);
        if (sent === 0 && edition.owner.startsWith('key:')) {
          const channels = ChannelsConfigSchema.safeParse((this.ctx.config.value as { channels?: unknown }).channels ?? {});
          const createdBy = this.ctx.keys.get(edition.owner.slice(4))?.created_by ?? '';
          if ((!channels.success || channels.data.notify_key_creator) && createdBy.startsWith('user:')) sent = await hooks.notify(createdBy, message);
        }
        results.chat = sent > 0 ? 'sent' : 'skipped: no linked chat with notifications on';
      } catch (error) {
        results.chat = `failed: ${errorMessage(error)}`;
      }
    }

    if (settings.deliver_email) {
      const to = this.emailOf(edition);
      if (!this.ctx.mailer.configured()) results.email = 'skipped: outgoing mail is not set up on this server';
      else if (!to) results.email = 'skipped: no verified email address';
      else {
        try {
          const escape = (value: string): string => value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] as string);
          await this.ctx.mailer.send(to, {
            subject: title,
            text,
            html: `<ul>${edition.lines.map((line) => `<li>${escape(line.text)}</li>`).join('')}</ul><p><a href="${escape(link)}">Play it and see the details</a></p>`,
          });
          results.email = 'sent';
        } catch (error) {
          results.email = `failed: ${errorMessage(error)}`;
        }
      }
    }
    const current = this.store.get(edition.id);
    if (current) this.store.save({ ...current, delivery: results, delivered_at: this.now() });
    this.ctx.audit.record({ action: 'daily_slice.deliver', actor: 'system', target: edition.owner, detail: { edition: edition.id, ...results } });
  }

  // ---- reading ----

  toApi(row: EditionRow): SliceEdition {
    const jobs = this.options.generators()?.jobs;
    const audio = row.audio_job ? jobs?.get(row.audio_job) : null;
    return {
      id: row.id, created_at: row.created_at, deliver_at: row.deliver_at, window_from: row.window_from, window_to: row.window_to, reason: row.reason, status: row.status, format: row.format, host_name: row.host_name,
      headline: row.headline, lines: row.lines, script: row.script,
      audio_url: audio?.state === 'succeeded' ? `/api/daily-slice/editions/${row.id}/audio` : null,
      video_url: row.video_state === 'ready' ? `/api/daily-slice/editions/${row.id}/video` : null,
      video_state: row.video_state, delivery: row.delivery, delivered_at: row.delivered_at, error: row.error,
    };
  }

  require(principal: Principal, id: string): EditionRow {
    const row = EDITION_ID.test(id) ? this.store.get(id) : null;
    if (!row || (row.owner !== identityOf(principal).owner && !isAdmin(principal))) throw notFound('no such briefing');
    return row;
  }

  list(principal: Principal, limit = 30): SliceEdition[] {
    return this.store.list(identityOf(principal).owner, Math.max(1, Math.min(200, limit))).map((row) => this.toApi(row));
  }

  file(row: EditionRow, which: 'audio' | 'video'): string {
    const jobs = this.options.generators()?.jobs;
    const record = jobs ? jobs.get((which === 'audio' ? row.audio_job : row.video_job) ?? '') : null;
    const file = record && jobs && record.state === 'succeeded' ? jobs.file(record, which === 'audio' ? 'speech.mp3' : 'video.mp4') : null;
    if (!file) throw notFound(which === 'audio' ? 'this briefing has no recording' : 'this briefing has no video (yet)');
    return file;
  }

  remove(row: EditionRow): void {
    if (this.working.has(row.id)) throw new ApiError(409, 'conflict', 'This briefing is still being made');
    this.dropJobs(row);
    this.store.remove(row.id);
  }

  private dropJobs(row: EditionRow): void {
    const jobs = this.options.generators()?.jobs;
    if (!jobs) return;
    for (const id of [row.audio_job, row.video_job]) {
      const record = id ? jobs.get(id) : null;
      if (!record) continue;
      try {
        if (jobs.isActive(record.id)) void jobs.cancel(record.id).catch(() => undefined);
        else jobs.remove(record);
      } catch {
        /* the sweeper takes what is left */
      }
    }
  }

  private prune(owner: string): void {
    try {
      for (const row of this.store.beyond(owner, this.options.config().keep_editions)) {
        if (this.working.has(row.id)) continue;
        this.dropJobs(row);
        this.store.remove(row.id);
      }
    } catch (error) {
      this.ctx.log.debug({ error: errorMessage(error) }, 'daily slice: could not prune old briefings');
    }
  }
}
