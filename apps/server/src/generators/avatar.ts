import { randomBytes } from 'node:crypto';
import { refuseInIncognito } from '../incognito.js';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isAdmin, principalActor, type Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { ApiError, toApiError } from '../http/errors.js';
import { API_PROFILES, type ProfileSelector, type RouteContext, type RouteDef } from '../http/registry.js';
import type { PoolScheduler } from '../pool/scheduler.js';
import type { WorkerEvent } from '../pool/worker.js';
import { randomId } from '../util/crypto.js';
import { errorMessage, isRecord, nowS, sleep, writeFileAtomic } from '../util/misc.js';
import type { Api } from './api.js';
import { InterpretError, checkInterpret, interpretDirection, interpretOptions, interpretSpeech, languageName, type InterpretPlan, type InterpretSpeech } from '@moonpie/shared';
import * as S from './avatar-settings.js';
import { sendFile, type GeneratorsConfig } from './files.js';
import type { JobRecord, JobService } from './jobs.js';
import { makePoster } from './media.js';
import { imageSize, parseMultipart, sniff } from './uploads.js';
import { speechMessages } from './translate.js';
import { VoiceLibrary } from './voices.js';

/**
 * The avatar: a port of the legacy `ai3d/avatar/avatar_api.py` (workers/avatar/README.md "What the parent must
 * implement"; line numbers in comments are `avatar_api.py:NN`). Power (the face and voice workers as one unit on one
 * GPU), looks, voices, presets, the background camera glance, and the conversation turn: three concurrent tasks
 * (brain: speech to text and the token-streamed reply, cut into sentences; mouth: one sentence of speech at a time;
 * face: lip-synced frames) whose output is the legacy binary TLV stream (`J` JSON, `A` audio, `V` video frame).
 *
 * Differences from the legacy service, all listed in test/generators/CONFORMANCE.md:
 *  - the caller needs the `avatar` scope (legacy: any key the LLM accepted);
 *  - the reply comes from the server's own LLM gateway, in process, streamed (queued and accounted as the caller);
 *  - conversation memory, the pending glance and the kept call audio are private to the caller; looks, voices and
 *    presets a caller adds are theirs (built-in and imported ones are shared). Power, the look being prepared and
 *    the frame-rate hint stay global, as before: there is one avatar GPU unit.
 */

export const VARIANTS = ['neutral', 'happy', 'serious', 'surprised', 'sad'] as const;
type Variant = (typeof VARIANTS)[number];
const LOOK_ID = /^[a-z0-9][a-z0-9-]{0,40}$/;
const VOICE_ID = /^v[0-9a-f]{8}$/;
const SESSION_ID = /^[A-Za-z0-9_-]{4,64}$/;
const LOOK_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.mp4', '.mov', '.webm', '.mkv'];
/** The largest side of a look picture (its header is read before ffmpeg or the worker sees it). */
const MAX_LOOK_SIDE = 8192;
/** Conversations one caller keeps at once (a page reload starts a new one; the old ones are forgotten first). */
const SESSIONS_PER_OWNER = 8;
const FPS = 25;

// Re-exported for callers that only need the settings.
export const SCHEMA = S.SCHEMA;
export const DEFAULTS = S.DEFAULTS;
export const cleanSettings = S.clean;
export const buildPrompt = S.buildPrompt;

// ---- text helpers (:624-664) ------------------------------------------------------------------------------------

const SPOKEN_JUNK = /[*_#`~>|]+|\[[^\]]{0,80}\]|\([^)]{0,3}\)|[\u{1F000}-\u{1FAFF}☀-➿️]/gu;
const TAG = /^\s*\[([A-Za-z]+)\]\s*/;
const ENDS = /([.!?…]+["'”’)\]]*)(\s+)/g;
const CLAUSE = /([,;:—–])(\s+)/g;
const WORD = /[\p{L}\p{N}_]/u;

export function speakable(text: string): string {
  return text.replace(SPOKEN_JUNK, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Cuts streamed text into sentences as soon as each one is complete. The very first piece may end at a comma, so the
 * avatar starts speaking about a second sooner instead of waiting for a long opening sentence.
 */
export class Sentences {
  buf = '';
  first = true;

  feed(delta: string): string[] {
    this.buf += delta;
    const out: string[] = [];
    let start = 0;
    for (const match of this.buf.matchAll(ENDS)) {
      const end1 = match.index + (match[1] as string).length;
      const piece = this.buf.slice(start, end1);
      // too short to stand alone ("Hi!"): let it ride with the next sentence
      if (piece.trim().length < 12) continue;
      out.push(piece.trim());
      start = match.index + match[0].length;
    }
    this.buf = this.buf.slice(start);
    if (this.first && out.length === 0) {
      for (const match of this.buf.matchAll(CLAUSE)) {
        const end1 = match.index + (match[1] as string).length;
        if (end1 < 28) continue;
        const end = match.index + match[0].length;
        // a little of the next clause is in: this comma is not a typo
        if (this.buf.length - end >= 8) {
          out.push(this.buf.slice(0, end1).trim());
          this.buf = this.buf.slice(end);
        }
        break;
      }
    }
    if (out.length) this.first = false;
    return out;
  }

  rest(): string {
    const rest = this.buf.trim();
    this.buf = '';
    return rest;
  }
}

/**
 * The reply starts with its facial expression, e.g. "[happy] ": this takes it out of the stream (:793-806). `feed`
 * returns the text to pass on (null while the tag may still be arriving); `variant` is the expression found, if it is
 * one of the five. After the start of the reply it passes everything through.
 */
export class ExpressionTag {
  private open = true;
  private buf = '';
  variant: Variant | null = null;

  feed(delta: string): string | null {
    if (!this.open) return delta;
    this.buf += delta;
    let piece: string;
    const match = TAG.exec(this.buf);
    if (match) {
      const word = (match[1] as string).toLowerCase();
      if ((VARIANTS as readonly string[]).includes(word)) this.variant = word as Variant;
      piece = this.buf.slice(match[0].length);
    } else if (this.buf.trimStart().startsWith('[') && this.buf.length < 24) {
      return null; // the tag is still arriving
    } else piece = this.buf;
    this.open = false;
    return piece || null;
  }
}

/** One frame of the turn stream: kind byte, uint32 big-endian length, payload (:616-617). */
export function tlv(kind: 'J' | 'A' | 'V', payload: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.write(kind, 0, 'latin1');
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}
const event = (fields: Record<string, unknown>): Buffer => tlv('J', Buffer.from(JSON.stringify(fields), 'utf8'));
const u32 = (value: number): Buffer => {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value >>> 0, 0);
  return out;
};

/** An async queue with an optional bound (the legacy `asyncio.Queue(maxsize)`); `close` wakes everybody. */
class Chan<T> {
  private readonly items: (T | null)[] = [];
  private readonly takers: ((item: T | null) => void)[] = [];
  private readonly putters: (() => void)[] = [];
  private closed = false;

  constructor(private readonly max = Infinity) {}

  async put(item: T | null): Promise<void> {
    while (this.items.length >= this.max && !this.closed) await new Promise<void>((resolve) => this.putters.push(resolve));
    if (this.closed) return;
    const taker = this.takers.shift();
    if (taker) taker(item);
    else this.items.push(item);
  }

  get(): Promise<T | null> {
    if (this.items.length) {
      const item = this.items.shift() as T | null;
      this.putters.shift()?.();
      return Promise.resolve(item);
    }
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => this.takers.push(resolve));
  }

  close(): void {
    this.closed = true;
    for (const taker of this.takers.splice(0)) taker(null);
    for (const putter of this.putters.splice(0)) putter();
  }
}

interface Glance {
  done: boolean;
  result: Promise<string>;
}

interface Session {
  messages: { role: string; content: unknown }[];
  t: number;
  /** Speaker baseline for `describeTone`. */
  tone: Record<string, number>;
  glance: Glance | null;
  /** Where the remembered window starts (it moves in steps: `historyFor`). */
  start: number;
  /** What the user said into the microphone: PCM clips kept for "voice from this call" (at most 90 s). */
  spoke: Buffer[];
}

/** The remembered part of the conversation (:551-561). It moves forward in steps, not every turn. */
export function historyFor(session: Pick<Session, 'messages' | 'start'>, settings: Record<string, unknown>): { role: string; content: unknown }[] {
  const keep = Math.trunc(Number(settings.memory)) * 2;
  const messages = session.messages;
  if (!keep) return [];
  let start = Math.min(session.start ?? 0, messages.length);
  if (messages.length - start > keep + Math.max(8, Math.floor(keep / 2))) start = messages.length - keep;
  session.start = start - (start % 2);
  return messages.slice(session.start);
}

type PowerState = 'off' | 'starting' | 'on' | 'error';
type Write = (frame: Buffer) => void | Promise<void>;

export class AvatarService {
  private state: PowerState = 'off';
  private message = '';
  private gpu: number | null = null;
  private since = nowS();
  private lastTurn = nowS();
  private misses = 0;
  private workers: Record<string, unknown> = {};
  private watchdog: NodeJS.Timeout | null = null;
  private preparing: { look: string | null; variant: string | null; error: string | null; error_look: string | null } = { look: null, variant: null, error: null, error_look: null };
  private readonly sessions = new Map<string, Session>();
  /** How fast frames have been arriving from the face worker, as a hint for the page's buffer. */
  private rate = 25.0;
  private readonly model = 'avatar';
  /** The voice library, shared with `/v1/audio/voices` (set by the extension; made here when it is not). */
  library: VoiceLibrary | null = null;
  /** The avatar never has two of its own LLM requests in flight: the glance, the wake-up and the reply take turns. */
  private llmLock: Promise<void> = Promise.resolve();

  constructor(
    private readonly ctx: AppContext,
    private readonly pool: PoolScheduler,
    private readonly jobs: JobService,
    private readonly config: () => GeneratorsConfig,
  ) {}

  private get root(): string {
    return join(this.ctx.paths.outputs, 'avatar');
  }
  get looksDir(): string {
    return join(this.root, 'looks');
  }
  get voicesDir(): string {
    return join(this.root, 'voices');
  }

  start(): void {
    mkdirSync(this.looksDir, { recursive: true });
    mkdirSync(this.voicesDir, { recursive: true });
    // A pin left by a run that ended without switching off (the legacy `drop_stale_leases`, :190-200).
    if (this.pool.config.pinned.includes(this.model)) this.pool.unpin(this.model);
    this.watchdog = setInterval(() => this.watch(), 3000);
    this.watchdog.unref();
  }

  async stop(): Promise<void> {
    if (this.watchdog) clearInterval(this.watchdog);
    if (this.state === 'on' || this.state === 'starting') {
      try {
        this.off('The avatar service is restarting');
      } catch {
        // The config store is already closed: the stale pin is dropped at the next start.
      }
    }
  }

  // ---- power (:74-206) --------------------------------------------------------------------------------------

  private replica(): { state: string; gpus: number[] } | null {
    return this.pool.snapshot().replicas.find((replica) => replica.model === this.model) ?? null;
  }

  /** Is the avatar's own voice process up? (`/v1/audio/speech` then uses it instead of loading a second copy.) */
  voiceReady(): boolean {
    return this.state === 'on' && this.replica()?.state === 'ready';
  }

  isOn(): boolean {
    return this.state === 'on';
  }

  private setState(state: PowerState, message = ''): void {
    this.state = state;
    this.message = message;
    this.since = nowS();
    this.ctx.log.info({ power: state, message }, 'avatar power');
  }

  view(): Record<string, unknown> {
    const idle = this.config().avatar.idle_off_s;
    const left = this.state === 'on' ? Math.max(0, Math.trunc(idle - (nowS() - this.lastTurn))) : null;
    return { state: this.state, message: this.message, gpu: this.gpu, since: this.since, idle_off_in: left, workers: this.workers };
  }

  on(principal: Principal | null = null): void {
    if (this.state === 'starting' || this.state === 'on') return;
    if (!this.pool.hasGenerator(this.model)) throw new ApiError(503, 'model_unavailable', 'The avatar is not installed on this server');
    this.gpu = null;
    this.workers = {};
    this.misses = 0;
    this.setState('starting', 'Asking for a GPU');
    this.pool.pin(this.model);
    if (principal) void this.wakeLlm(principal).catch(() => undefined);
  }

  off(why = ''): void {
    if (this.state === 'off') return;
    this.gpu = null;
    this.workers = {};
    this.setState('off', why);
    // The workers linger for the model's idle TTL (legacy: 180 s), so switching straight back on is instant.
    this.pool.unpin(this.model);
  }

  private watch(): void {
    if (this.state === 'starting') {
      const replica = this.replica();
      const unhealthy = this.pool.unhealthyReason(this.model);
      if (unhealthy) {
        this.pool.unpin(this.model);
        this.gpu = null;
        this.setState('error', `Could not start: ${unhealthy}`.slice(0, 300));
      } else if (replica?.state === 'ready') {
        this.gpu = replica.gpus[0] ?? null;
        this.lastTurn = nowS();
        this.setState('on', `Running on GPU ${this.gpu ?? '?'}`);
      } else this.message = replica?.state === 'loading' ? `Loading the voice and face models on GPU ${replica.gpus[0] ?? '?'}` : 'Waiting for a free GPU';
      return;
    }
    if (this.state !== 'on') return;
    const idleOff = this.config().avatar.idle_off_s;
    if (nowS() - this.lastTurn > idleOff) return this.off(`Turned off after ${Math.floor(idleOff / 60)} minutes without conversation`);
    const replica = this.replica();
    if (replica && (replica.state === 'ready' || replica.state === 'draining')) {
      this.misses = 0;
      // The legacy page shows `power.workers.face` / `.voice` (the workers' health answers).
      this.workers = { face: { state: replica.state, gpus: replica.gpus }, voice: { state: replica.state, gpus: replica.gpus } };
    } else if (++this.misses >= 5) this.off('The GPU was needed elsewhere, so the avatar was turned off');
  }

  /** `Power.urls` (:152-155): every route that needs the workers. */
  private requireOn(): void {
    if (this.state !== 'on') throw new ApiError(409, 'conflict', 'The avatar is off. Turn it on first.');
  }

  // ---- the language model (:270-292, :521-541, :564-568) ----------------------------------------------------

  private llmModel(): { id: string } | null {
    const wanted = this.config().avatar.llm_model;
    return (wanted ? this.ctx.models.resolve(wanted) : this.ctx.models.defaultModel()) ?? null;
  }

  private llmLoaded(): boolean {
    const model = this.llmModel();
    return model ? this.ctx.replicas.capacity(model.id) > 0 : false;
  }

  /** Run `task` with the avatar's LLM lock held. */
  private async withLlm<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.llmLock;
    let release!: () => void;
    this.llmLock = new Promise<void>((resolve) => (release = resolve));
    await previous;
    try {
      return await task();
    } finally {
      release();
    }
  }

  /**
   * Call with the LLM lock held, just before asking the model (legacy `llm_free`, :527-541): waits, at most `limitS`,
   * until the model can take the request at once. The legacy LLM ran one request at a time, so "free" was "nothing in
   * flight"; here it is "nothing in flight, or a free slot and nobody queued", which is the same thing on a one-slot
   * model and does not stall behind other users of a model with several slots.
   */
  private async llmFree(limitS = 20): Promise<void> {
    const model = this.llmModel();
    if (!model) return;
    const end = Date.now() + limitS * 1000;
    while (Date.now() < end) {
      try {
        const demand = this.ctx.queue.demand(model.id);
        if (demand.running === 0 && demand.waiting === 0) return;
        if (demand.waiting === 0 && this.ctx.replicas.freeSlots(model.id) > 0) return;
      } catch {
        return;
      }
      await sleep(50);
    }
  }

  /**
   * One request to the server's own LLM gateway, in process: admitted, queued and accounted as the caller, exactly as
   * `POST /v1/chat/completions` would be (`LlmGateway.runStream` / `runJson`).
   */
  private llmCall(principal: Principal, route: string, body: Record<string, unknown>, signal: AbortSignal): { admission: ReturnType<AppContext['llm']['admit']>; requestId: string; route: string; kind: 'chat'; body: Record<string, unknown>; clientIp: null; signal: AbortSignal } {
    const admission = this.ctx.llm.admit(principal, this.config().avatar.llm_model ?? undefined, 'interactive');
    return { admission, requestId: `req_avt${randomId(17)}`, route, kind: 'chat', body: { ...body, model: admission.model.id }, clientIp: null, signal };
  }

  /**
   * The model loads on the first request after a restart, which takes minutes. Start that while the voice and face
   * models load, not when the user says their first sentence (:277-292).
   */
  private async wakeLlm(principal: Principal): Promise<void> {
    if (this.llmLoaded()) return;
    const model = this.llmModel();
    if (!model) return;
    this.ctx.log.info('the language model is not loaded: waking it');
    try {
      await this.withLlm(async () => {
        await this.ctx.llm.runJson(this.llmCall(principal, '/avatar/api/power', { max_tokens: 1, chat_template_kwargs: { enable_thinking: false }, messages: [{ role: 'user', content: 'Hi' }] }, AbortSignal.timeout(900_000)));
      });
      this.ctx.log.info('the language model is loaded');
    } catch (error) {
      this.ctx.log.warn({ error: errorMessage(error) }, 'waking the language model failed');
    }
  }

  // ---- looks (:220-248, :339-431) ---------------------------------------------------------------------------

  private readJson(file: string): Record<string, unknown> | null {
    try {
      const value = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      return isRecord(value) ? value : null;
    } catch {
      return null;
    }
  }

  /** Things a caller added are theirs; built-in and imported ones (no owner) are shared; admins see everything. */
  private mine(principal: Principal | null, owner: unknown): boolean {
    if (owner === undefined || owner === null || owner === '') return true;
    if (!principal) return false;
    return isAdmin(principal) || owner === principalActor(principal);
  }

  /**
   * Whether the caller may change or delete an item: their own, or (shared items, no owner) an admin's. Anybody may
   * use a shared item; only an admin may delete or rebuild it.
   */
  private manages(principal: Principal | null, owner: unknown): boolean {
    if (owner === undefined || owner === null || owner === '') return !principal || isAdmin(principal);
    return this.mine(principal, owner);
  }

  /**
   * A look's folder. A folder without a readable look.json is not a look (an upload still being written, or the
   * window between deleting look.json and the folder): it is unknown, never "shared".
   */
  lookDir(principal: Principal | null, look: string, manage = false): string {
    const dir = join(this.looksDir, look);
    if (!LOOK_ID.test(look) || !existsSync(dir) || !statSync(dir).isDirectory()) throw new ApiError(404, 'not_found', 'Unknown look');
    const meta = this.readJson(join(dir, 'look.json'));
    if (!meta || !this.mine(principal, meta.owner)) throw new ApiError(404, 'not_found', 'Unknown look');
    if (manage && !this.manages(principal, meta.owner)) throw new ApiError(403, 'forbidden', 'A shared look can only be changed by an admin');
    return dir;
  }

  looks(principal: Principal | null): Record<string, unknown>[] {
    if (!existsSync(this.looksDir)) return [];
    const rows: Record<string, unknown>[] = [];
    for (const id of readdirSync(this.looksDir).sort()) {
      const dir = join(this.looksDir, id);
      try {
        if (!statSync(dir).isDirectory()) continue;
      } catch {
        continue;
      }
      const meta = this.readJson(join(dir, 'look.json'));
      if (!meta || !this.mine(principal, meta.owner)) continue;
      const preps: Record<string, Record<string, unknown>> = {};
      for (const variant of VARIANTS) {
        const prepared = this.readJson(join(dir, 'prepared', variant, 'meta.json'));
        if (prepared) preps[variant] = prepared;
      }
      const base = preps.neutral ?? null;
      const chin = base?.extra_margin ?? null;
      const still = !['.mp4', '.mov', '.webm', '.mkv'].some((ext) => existsSync(join(dir, `source${ext}`)));
      rows.push({
        id,
        name: meta.name ?? id,
        builtin: Boolean(meta.builtin),
        prepared: Boolean(base),
        chin,
        still,
        variants: Object.entries(preps).filter(([, prepared]) => (prepared.extra_margin ?? null) === chin).map(([variant]) => variant),
        frames: base?.frames ?? null,
        width: base?.width ?? null,
        height: base?.height ?? null,
      });
    }
    return rows.sort((a, b) => Number(!a.builtin) - Number(!b.builtin) || (String(a.name).toLowerCase() < String(b.name).toLowerCase() ? -1 : String(a.name).toLowerCase() > String(b.name).toLowerCase() ? 1 : 0));
  }

  /** `POST /api/looks` (:365-385): the upload is kept, a poster is made with ffmpeg, the look is prepared on first use. */
  async addLook(principal: Principal | null, file: Buffer, _filename: string, name: string): Promise<{ id: string }> {
    // Typed by the first bytes, never by the file name the client sent: what is stored as source.<ext> and handed to
    // ffmpeg (with that type as -f) is a picture or a clip, not a playlist ffmpeg would follow.
    const type = sniff(file);
    const ext = type ? `.${type.ext}` : '';
    if (!type || !LOOK_EXTENSIONS.includes(ext)) throw new ApiError(422, 'invalid_request', 'Use a picture (PNG, JPG, WebP) or a short clip (MP4, MOV, WebM)');
    if (file.length > 120 * 1024 * 1024) throw new ApiError(413, 'payload_too_large', 'The file is larger than 120 MB');
    if (type.family === 'image') {
      // The header may declare any size (20000 x 20000 costs gigabytes in ffmpeg and the GPU worker): read it first.
      const size = imageSize(file);
      if (!size) throw new ApiError(422, 'invalid_request', 'The size of this picture could not be read');
      if (Math.max(size.width, size.height) > MAX_LOOK_SIDE) throw new ApiError(422, 'invalid_request', `The picture is larger than ${MAX_LOOK_SIDE} px on a side`);
    }
    const limit = this.config().avatar.max_looks_per_owner;
    if (principal && limit > 0 && this.ownLooks(principal) >= limit) throw new ApiError(409, 'conflict', `You have ${limit} looks, the most one key or user may keep: delete one first`);
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'look';
    const id = `${slug}-${randomBytes(3).toString('hex')}`;
    const dir = join(this.looksDir, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `source${ext}`), file, { mode: 0o640 });
    const made = await makePoster(join(dir, `source${ext}`), join(dir, 'poster.jpg'));
    if (!made || !existsSync(join(dir, 'poster.jpg'))) {
      rmSync(dir, { recursive: true, force: true });
      throw new ApiError(422, 'invalid_request', 'That file could not be read as a picture or clip');
    }
    writeFileAtomic(join(dir, 'look.json'), JSON.stringify({ id, name: name.trim().slice(0, 40) || 'My look', builtin: false, ...(principal ? { owner: principalActor(principal) } : {}) }), 0o640);
    return { id };
  }

  /** Looks the caller uploaded (shared and built-in ones are not theirs). */
  private ownLooks(principal: Principal): number {
    if (!existsSync(this.looksDir)) return 0;
    const owner = principalActor(principal);
    let count = 0;
    for (const id of readdirSync(this.looksDir)) if (this.readJson(join(this.looksDir, id, 'look.json'))?.owner === owner) count += 1;
    return count;
  }

  deleteLook(principal: Principal | null, look: string): void {
    const dir = this.lookDir(principal, look, true);
    if (this.readJson(join(dir, 'look.json'))?.builtin) throw new ApiError(403, 'forbidden', 'Built-in looks cannot be deleted');
    rmSync(dir, { recursive: true, force: true });
  }

  poster(principal: Principal | null, look: string): string {
    const dir = this.lookDir(principal, look);
    const file = [join(dir, 'prepared', 'neutral', 'poster.jpg'), join(dir, 'poster.jpg'), join(dir, 'portrait.png')].find((candidate) => existsSync(candidate));
    if (!file) throw new ApiError(404, 'not_found', 'No picture yet');
    return file;
  }

  idle(principal: Principal | null, look: string, variant: string): string {
    if (!(VARIANTS as readonly string[]).includes(variant)) throw new ApiError(404, 'not_found', 'Unknown expression');
    const file = join(this.lookDir(principal, look), 'prepared', variant, 'idle.mp4');
    if (!existsSync(file)) throw new ApiError(409, 'conflict', 'This look is not prepared yet');
    return file;
  }

  /** Remove a finished step job and its scratch directory (worker jobs of a turn never outlive it). */
  private drop(job: JobRecord | null): void {
    if (!job) return;
    try {
      if (!this.jobs.isActive(job.id)) this.jobs.remove(job);
    } catch {
      // The row is swept with the other hidden jobs.
    }
  }

  /**
   * Run one op on the avatar replica (`worker: 'voice'`: its voice process) and wait for it. Throws the worker's
   * message; the caller drops the returned job when it has read what it needs.
   */
  private async run(principal: Principal | null, op: string, spec: Record<string, unknown>, options: { worker?: string; onEvent?: (event: WorkerEvent) => void; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<JobRecord> {
    const def = this.pool.worker(this.model);
    // A development stand-in without this op runs its own job; the relay still gets its events.
    const stand = def?.devSpec && !def.manifest.ops?.[op] ? def.devSpec : null;
    const job = this.jobs.submit({
      id: this.jobs.newId('avatar'),
      kind: 'avatar',
      model: this.model,
      op: stand ? (def?.manifest.default_op ?? op) : op,
      spec: stand ? { ...stand } : spec,
      meta: { hidden: true, worker: options.worker ?? null, logical_op: op },
      principal,
      cls: 'interactive',
      onWorkerEvent: options.onEvent,
    });
    const cancel = (): void => void this.jobs.cancel(job.id).catch(() => undefined);
    if (options.signal?.aborted) cancel();
    options.signal?.addEventListener('abort', cancel, { once: true });
    try {
      const done = await this.jobs.wait(job.id, options.timeoutMs ?? 120_000).catch((error: unknown) => {
        cancel();
        throw error;
      });
      if (done.state !== 'succeeded') {
        const status = typeof done.params.result.http_status === 'number' ? done.params.result.http_status : 502;
        const failure = new ApiError(status, 'upstream_error', done.error?.message ?? `the ${op} step did not finish`);
        this.drop(done);
        throw failure;
      }
      return done;
    } finally {
      options.signal?.removeEventListener('abort', cancel);
    }
  }

  /**
   * Starts preparing in the background; the page watches `/api/state` for it to finish. The plain expression is made
   * first so the look can be used; the other expressions follow while you already talk (:403-431).
   */
  prepare(principal: Principal | null, look: string, input: Record<string, unknown>): Record<string, unknown> {
    const force = input.force === true;
    // Preparing on first use is open to everyone who may use the look; rebuilding a prepared one changes it for every
    // user, so a shared look needs an admin for that: `force`, or another `chin` than it was prepared with (the worker
    // rebuilds whenever the margin differs).
    let dir = this.lookDir(principal, look, force);
    const stored = this.readJson(join(dir, 'prepared', 'neutral', 'meta.json'));
    const storedChin = stored && typeof stored.extra_margin === 'number' ? stored.extra_margin : null;
    const chin = input.chin === undefined || input.chin === null ? (storedChin ?? 10) : Math.trunc(Number(input.chin));
    if (!Number.isFinite(chin)) throw new ApiError(422, 'invalid_request', 'chin must be a whole number');
    if (!force && storedChin !== null && chin !== storedChin) dir = this.lookDir(principal, look, true);
    this.requireOn();
    if (this.preparing.look) return { status: 'busy', look: this.preparing.look };
    const expressions = input.expressions === undefined || input.expressions === null ? true : input.expressions === true;
    this.preparing = { look, variant: 'neutral', error: null, error_look: null };
    void (async () => {
      try {
        for (const variant of VARIANTS) {
          this.preparing.variant = variant;
          let failure: string | null = null;
          try {
            this.drop(await this.run(principal, 'prepare', { look_dir: dir, variant, extra_margin: chin, force }, { timeoutMs: 1_200_000 }));
          } catch (error) {
            if (!(error instanceof ApiError) || error.status === 504) throw error;
            failure = error.message;
          }
          if (failure !== null) {
            if (variant === 'neutral') Object.assign(this.preparing, { error: failure.slice(0, 300), error_look: look });
            break;
          }
          if (!expressions) break;
        }
      } catch (error) {
        if (this.preparing.variant === 'neutral') Object.assign(this.preparing, { error: `Preparing failed: ${errorMessage(error)}`.slice(0, 300), error_look: look });
      } finally {
        this.preparing.look = null;
      }
    })();
    return { status: 'preparing', look };
  }

  // ---- voices (:434-517) ------------------------------------------------------------------------------------

  private get voiceLibrary(): VoiceLibrary {
    this.library ??= new VoiceLibrary(this.ctx, this.voicesDir);
    return this.library;
  }

  /** The WAV of a voice sample the caller may use, or null (a deleted voice falls back to the built-in one). */
  samplePath(principal: Principal | null, id: unknown): string | null {
    return this.voiceLibrary.samplePath(principal, id);
  }

  async voices(principal: Principal | null): Promise<Record<string, unknown>> {
    const cache = join(this.root, 'kokoro-voices.json');
    let rows: unknown[] | null = null;
    if (this.state === 'on') {
      const listed = await this.run(principal, 'voices', {}, { worker: 'voice', timeoutMs: 5000 }).catch(() => null);
      if (Array.isArray(listed?.params.result.kokoro)) {
        rows = listed.params.result.kokoro;
        try {
          mkdirSync(this.root, { recursive: true });
          writeFileAtomic(cache, JSON.stringify(rows), 0o640);
        } catch {
          // The list is still answered.
        }
      }
      this.drop(listed);
    }
    if (rows === null) {
      try {
        const cached = JSON.parse(readFileSync(cache, 'utf8')) as unknown;
        if (!Array.isArray(cached)) throw new Error('not a list');
        rows = cached;
      } catch {
        rows = [{ id: 'af_heart', name: 'Heart', language: 'English (US)', gender: 'female' }];
      }
    }
    return { kokoro: rows, samples: this.voiceLibrary.legacyRows(principal) };
  }

  /**
   * A voice sample for the Expressive engine: up to 20 s of speech, silence at the start removed, rumble cut,
   * loudness evened out, mono 24 kHz (legacy `make_voice`, :471-486; ffmpeg runs here, so it works while the avatar
   * is off, as before). Stored in the voice library, so the Voice studio sees it too; the answer is the legacy one.
   */
  private async makeVoice(principal: Principal | null, data: Buffer, name: string, inputFormat: string[], source: 'upload' | 'call'): Promise<Record<string, unknown>> {
    const made = await this.voiceLibrary.clone(principal, { bytes: data, inputFormat, name, consent: false, source, legacy: true });
    return { id: made.id, name: made.name };
  }

  addVoice(principal: Principal | null, file: Buffer, name: string): Promise<Record<string, unknown>> {
    if (file.length > 40 * 1024 * 1024) throw new ApiError(413, 'payload_too_large', 'The recording is larger than 40 MB');
    return this.makeVoice(principal, file, name, [], 'upload');
  }

  /**
   * What the user has said into the microphone during this call, as one mono 16 kHz PCM recording: the longest kept
   * clips first until 20 s, 150 ms apart (:494-508). Under 6 s is refused with the legacy sentence.
   */
  callAudio(principal: Principal, session: unknown): Buffer {
    if (typeof session !== 'string' || !SESSION_ID.test(session)) throw new ApiError(422, 'invalid_request', 'session must be 4 to 64 letters, digits, - or _');
    const clips = [...(this.sessions.get(this.sessionKey(principal, session))?.spoke ?? [])].sort((a, b) => b.length - a.length);
    const picked: Buffer[] = [];
    let total = 0;
    // longest sentences first: they carry the most voice per second
    for (const clip of clips) {
      if (total >= 16000 * 2 * 20) break;
      picked.push(clip);
      total += clip.length;
    }
    if (total < 16000 * 2 * 6) {
      throw new ApiError(422, 'invalid_request', 'Not enough of your voice yet: say a few more sentences to the avatar (about 10 ' + 'seconds in all), then try again');
    }
    const gap = Buffer.alloc(Math.floor((16000 * 2 * 15) / 100));
    return Buffer.concat(picked.flatMap((clip, index) => (index === 0 ? [clip] : [gap, clip])));
  }

  /** Builds a voice sample from what the user has said into the microphone during this call (:494-508). */
  voiceFromCall(principal: Principal, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (typeof input.session !== 'string' || !SESSION_ID.test(input.session)) throw new ApiError(422, 'invalid_request', 'session must be 4 to 64 letters, digits, - or _');
    const name = input.name === undefined || input.name === null ? 'My voice' : input.name;
    if (typeof name !== 'string' || name.length > 40) throw new ApiError(422, 'invalid_request', 'name must be at most 40 characters');
    return this.makeVoice(principal, this.callAudio(principal, input.session), name, ['-f', 's16le', '-ar', '16000', '-ac', '1'], 'call');
  }

  deleteVoice(principal: Principal | null, id: string): void {
    if (!VOICE_ID.test(id)) throw new ApiError(404, 'not_found', 'Unknown voice');
    // Somebody else's voice is, to this caller, a voice that does not exist: nothing is removed.
    this.voiceLibrary.remove(principal, id, true);
  }

  // ---- presets (:305-336) -----------------------------------------------------------------------------------

  private presetsFile(): string {
    return join(this.root, 'presets.json');
  }

  private userPresets(): Record<string, unknown>[] {
    try {
      const rows = JSON.parse(readFileSync(this.presetsFile(), 'utf8')) as unknown;
      return Array.isArray(rows) ? rows.filter(isRecord) : [];
    } catch {
      return [];
    }
  }

  private writePresets(rows: Record<string, unknown>[]): void {
    mkdirSync(this.root, { recursive: true });
    writeFileAtomic(this.presetsFile(), JSON.stringify(rows, null, 1), 0o640);
  }

  presets(principal: Principal | null): Record<string, unknown>[] {
    const own = this.userPresets()
      .filter((row) => this.mine(principal, row.owner))
      .map(({ owner: _owner, ...row }) => row);
    return [...S.PRESETS, ...own];
  }

  savePreset(principal: Principal | null, name: unknown, settings: unknown): Record<string, unknown> {
    if (typeof name !== 'string' || name.length < 1 || name.length > 60) throw new ApiError(422, 'invalid_request', 'name must be 1 to 60 characters');
    if (!isRecord(settings)) throw new ApiError(422, 'invalid_request', 'settings must be an object');
    const owner = principal ? principalActor(principal) : null;
    // Saving under a name the caller already used replaces that preset.
    const rows = this.userPresets().filter((row) => !((row.owner ?? null) === owner && String(row.name).toLowerCase() === name.trim().toLowerCase()));
    const limit = this.config().avatar.max_presets_per_owner;
    if (owner && limit > 0 && rows.filter((candidate) => candidate.owner === owner).length >= limit) {
      throw new ApiError(409, 'conflict', `You have ${limit} presets, the most one key or user may keep: delete one first`);
    }
    const row = { id: `user-${randomBytes(4).toString('hex')}`, name: name.trim(), builtin: false, settings: S.clean(settings) };
    rows.push({ ...row, ...(owner ? { owner } : {}) });
    this.writePresets(rows);
    return row;
  }

  deletePreset(principal: Principal | null, id: string): void {
    const rows = this.userPresets();
    const row = rows.find((candidate) => candidate.id === id && this.mine(principal, candidate.owner));
    if (!row) return;
    if (!this.manages(principal, row.owner)) throw new ApiError(403, 'forbidden', 'A shared preset can only be deleted by an admin');
    this.writePresets(rows.filter((candidate) => candidate !== row));
  }

  // ---- state ------------------------------------------------------------------------------------------------

  stateView(principal: Principal | null): Record<string, unknown> {
    const model = this.llmModel();
    const llm: Record<string, unknown> = model ? { name: model.id, label: model.id, healthy: true } : { name: null, label: 'not reachable', healthy: false };
    llm.loaded = this.llmLoaded();
    return { power: this.view(), looks: this.looks(principal), preparing: this.preparing, llm, rate: this.rate };
  }

  health(): Record<string, unknown> {
    return { ok: true, service: 'avatar', power: this.state, gpu: this.gpu };
  }

  // ---- sessions (:521, :544-548) ----------------------------------------------------------------------------

  private sessionKey(principal: Principal | null, session: string): string {
    return `${principalActor(principal)}\n${session}`;
  }

  private session(principal: Principal | null, id: string): Session {
    const key = this.sessionKey(principal, id);
    let session = this.sessions.get(key);
    if (session) {
      // Most recently used last: the Map's order is the eviction order.
      this.sessions.delete(key);
    } else {
      session = { messages: [], t: nowS(), tone: {}, glance: null, start: 0, spoke: [] };
      this.evictSessions(principalActor(principal));
    }
    this.sessions.set(key, session);
    session.t = nowS();
    return session;
  }

  /**
   * Room for one more conversation: a caller keeps at most {@link SESSIONS_PER_OWNER} (their least recently used goes
   * first, so one key cannot push everyone else's out), and all callers together `max_call_sessions`.
   */
  private evictSessions(owner: string): void {
    const prefix = `${owner}\n`;
    const own = [...this.sessions.keys()].filter((key) => key.startsWith(prefix));
    for (const key of own.slice(0, Math.max(0, own.length - SESSIONS_PER_OWNER + 1))) this.sessions.delete(key);
    const cap = this.config().avatar.max_call_sessions;
    for (const key of this.sessions.keys()) {
      if (this.sessions.size < cap) break;
      this.sessions.delete(key);
    }
  }

  reset(principal: Principal | null, session: unknown): void {
    if (typeof session !== 'string') throw new ApiError(422, 'invalid_request', 'session is required');
    this.sessions.delete(this.sessionKey(principal, session));
  }

  // ---- the camera glance (:571-613) -------------------------------------------------------------------------

  /**
   * A short description of what the camera shows, made while the user is still talking. It is asked as the next
   * message of the conversation itself (same instructions, same history), so the model reuses the prompt it already
   * read and the reply that follows reuses it too.
   */
  private async glance(principal: Principal, settings: Record<string, unknown>, session: Session, image: string): Promise<string> {
    const ask = '(This is not the user speaking. It is your own eyes: one picture from their camera, taken just now. ' + S.observePrompt(settings) + ' Write only those notes: no expression tag, no reply to the user.)';
    const body = {
      stream: false,
      max_tokens: 90,
      temperature: 0.2,
      chat_template_kwargs: { enable_thinking: false },
      messages: [
        { role: 'system', content: S.buildPrompt(settings)[0] },
        ...historyFor(session, settings),
        {
          role: 'user',
          content: [
            { type: 'text', text: ask },
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + image } },
          ],
        },
      ],
    };
    const started = Date.now();
    const answer = await this.withLlm(async () => {
      await this.llmFree();
      return (await this.ctx.llm.runJson(this.llmCall(principal, '/avatar/api/observe', body, AbortSignal.timeout(30_000)))).body as { choices?: { message?: { content?: unknown } }[] };
    });
    const content = answer.choices?.[0]?.message?.content;
    this.ctx.log.info({ seconds: Math.round((Date.now() - started) / 10) / 100 }, 'glance');
    return speakable((typeof content === 'string' ? content : '').replace(TAG, '')).slice(0, 400);
  }

  /** The page sends one camera picture as the user starts a sentence; the reply to that sentence uses the result. */
  observe(principal: Principal, input: Record<string, unknown>): { ok: boolean } {
    if (typeof input.session !== 'string' || !SESSION_ID.test(input.session)) throw new ApiError(422, 'invalid_request', 'session must be 4 to 64 letters, digits, - or _');
    if (input.settings !== undefined && input.settings !== null && !isRecord(input.settings)) throw new ApiError(422, 'invalid_request', 'settings must be an object');
    if (typeof input.image !== 'string' || input.image.length < 100 || input.image.length > 600_000) throw new ApiError(422, 'invalid_request', 'image must be a base64 JPEG of 100 to 600000 characters');
    const settings = S.clean(input.settings);
    const session = this.session(principal, input.session);
    if (!settings.see_user || this.state !== 'on') return { ok: false };
    // one look at a time, and never abandoned half-way: see llmFree()
    if (session.glance && !session.glance.done) return { ok: false };
    const glance: Glance = { done: false, result: Promise.resolve('') };
    glance.result = this.glance(principal, settings, session, input.image).finally(() => (glance.done = true));
    glance.result.catch(() => undefined);
    session.glance = glance;
    return { ok: true };
  }

  // ---- the turn (:667-910) ----------------------------------------------------------------------------------

  /** Checks made before the stream starts (they answer with an ordinary HTTP error). */
  checkTurn(principal: Principal | null, input: Record<string, unknown>): { settings: Record<string, unknown>; lookDir: string; interpret?: InterpretPlan | null } {
    if (typeof input.session !== 'string' || !SESSION_ID.test(input.session)) throw new ApiError(422, 'invalid_request', 'session must be 4 to 64 letters, digits, - or _');
    if (input.settings !== undefined && input.settings !== null && !isRecord(input.settings)) throw new ApiError(422, 'invalid_request', 'settings must be an object');
    if (input.text !== undefined && input.text !== null && (typeof input.text !== 'string' || input.text.length > 4000)) throw new ApiError(422, 'invalid_request', 'text must be at most 4000 characters');
    if (input.audio !== undefined && input.audio !== null && typeof input.audio !== 'string') throw new ApiError(422, 'invalid_request', 'audio must be base64');
    if (input.say !== undefined && input.say !== null && (typeof input.say !== 'string' || input.say.length > 1200)) throw new ApiError(422, 'invalid_request', 'say must be at most 1200 characters');
    if (input.images !== undefined && input.images !== null && (!Array.isArray(input.images) || input.images.length > 3 || input.images.some((image) => typeof image !== 'string'))) throw new ApiError(422, 'invalid_request', 'images must be at most 3 base64 pictures');
    if (input.cursor !== undefined && input.cursor !== null && (typeof input.cursor !== 'number' || !Number.isInteger(input.cursor))) throw new ApiError(422, 'invalid_request', 'cursor must be a whole number');
    // Interpreter (docs/INTERPRETER.md): the turn translates what was said instead of answering it.
    let interpret: InterpretPlan | null;
    try {
      interpret = checkInterpret(input.interpret);
    } catch (error) {
      if (error instanceof InterpretError) throw new ApiError(422, 'invalid_request', error.message, { param: error.param });
      throw error;
    }
    this.requireOn();
    const settings = S.clean(input.settings);
    if (interpret) {
      if (typeof input.say === 'string' && input.say) throw new ApiError(422, 'invalid_request', 'say cannot be used with interpret', { param: 'say' });
      if (interpret.voice === 'mine' && !this.samplePath(principal, settings.sample)) throw new ApiError(422, 'invalid_request', 'Your own voice needs a voice sample: record or pick one under Voice, or use a built-in voice', { param: 'interpret.voice' });
      for (const [language, voice] of [[interpret.to, interpret.voice], ...(interpret.speak_back ? [[interpret.from, 'builtin']] : [])] as [string, 'mine' | 'builtin'][]) {
        if (!interpretSpeech(language, voice, true, String(settings.voice))) throw new ApiError(422, 'invalid_request', `No voice of the avatar speaks ${languageName(language)}`, { param: 'interpret' });
      }
    }
    const look = String(settings.look);
    const dir = join(this.looksDir, look);
    const meta = LOOK_ID.test(look) ? this.readJson(join(dir, 'look.json')) : null;
    if (!meta || !this.mine(principal, meta.owner) || !existsSync(join(dir, 'prepared', 'neutral', 'meta.json'))) throw new ApiError(409, 'conflict', 'This look is not prepared yet');
    return { settings, lookDir: dir, interpret };
  }

  /**
   * One exchange, written to `write` as framed messages: `J user` / `J noticed` / `J notice`, `J text` deltas as the
   * model streams, per sentence `J seg`, `A` and its `V` frames, and finally `J done` (or `J error`).
   */
  async turn(principal: Principal, input: Record<string, unknown>, checked: { settings: Record<string, unknown>; lookDir: string; interpret?: InterpretPlan | null }, write: Write, signal: AbortSignal): Promise<void> {
    const s = checked.settings;
    const interp = checked.interpret ?? null;
    // Interpreter: which way this sentence goes (decided once it is heard) and how each side is spoken.
    let direction: 'me' | 'them' = interp?.speaker === 'them' ? 'them' : 'me';
    const voiceFor = (side: 'me' | 'them'): InterpretSpeech | null => (interp ? interpretSpeech(side === 'me' ? interp.to : interp.from, side === 'me' ? interp.voice : 'builtin', true, String(s.voice)) : null);
    const say = typeof input.say === 'string' ? input.say : '';
    const audio = typeof input.audio === 'string' ? input.audio : '';
    const images = Array.isArray(input.images) ? (input.images as string[]) : [];
    const greet = input.greet === true;
    const reqCursor = typeof input.cursor === 'number' ? input.cursor : 0;
    this.lastTurn = nowS();
    const t0 = performance.now();
    const elapsed = (): number => Math.round((performance.now() - t0) / 10) / 100;
    const timings: Record<string, number> = {};
    const once = (key: string): void => {
      if (!(key in timings)) timings[key] = elapsed();
    };
    const sentences = new Chan<[string, string]>();
    const audioQ = new Chan<[string, Buffer, string]>(2);
    const session = this.session(principal, String(input.session));
    const spoken: string[] = [];
    let userText: string | null = null;
    // the reply exactly as the model wrote it, and whether all of it was spoken
    const raw = { v: '', whole: false };
    // the facial expression: the model sets it per reply when expressions are on
    let mood = String(s.resting);
    let audioSeconds = 0;
    let failed = false;
    // Cut when the client goes away or a task fails: it cancels the worker jobs and the model stream.
    const stop = new AbortController();
    const onAbort = (): void => stop.abort();
    if (signal.aborted) stop.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    stop.signal.addEventListener('abort', () => {
      sentences.close();
      audioQ.close();
    });
    const out = async (frame: Buffer): Promise<void> => {
      if (!signal.aborted) await write(frame);
    };

    const streamReply = async (body: Record<string, unknown>, cut: Sentences | null, expression = true): Promise<void> => {
      const tag = expression ? new ExpressionTag() : null;
      let stream;
      try {
        stream = await this.ctx.llm.runStream(this.llmCall(principal, '/avatar/api/turn', body, AbortSignal.any([stop.signal, AbortSignal.timeout(900_000)])));
      } catch (error) {
        if (stop.signal.aborted) throw error;
        const failure = toApiError(error);
        throw new Error(`The language model answered ${failure.status}: ${failure.message.slice(0, 200)}`);
      }
      const decoder = new TextDecoder();
      let pending = '';
      const handle = async (line: string): Promise<void> => {
        if (!line.startsWith('data:') || line.endsWith('[DONE]')) return;
        let delta: unknown;
        let fault: unknown;
        try {
          const parsed = JSON.parse(line.slice(5)) as { choices?: { delta?: { content?: unknown } }[]; error?: { message?: unknown } };
          delta = (parsed.choices ?? [{}])[0]?.delta?.content;
          fault = parsed.error;
        } catch {
          return;
        }
        // A failure after the stream started is reported in-stream by the gateway.
        if (isRecord(fault)) throw new Error(`The language model answered 502: ${String(fault.message ?? 'the model stopped answering').slice(0, 200)}`);
        if (typeof delta !== 'string' || !delta) return;
        raw.v += delta;
        once('thought');
        const piece = tag ? tag.feed(delta) : delta;
        if (piece === null) return;
        if (tag?.variant && s.expressions) mood = tag.variant;
        await out(event({ type: 'text', delta: piece }));
        if (cut) for (const sentence of cut.feed(piece)) await sentences.put([speakable(sentence), mood]);
      };
      for await (const chunk of stream.body as unknown as AsyncIterable<Uint8Array>) {
        pending += decoder.decode(chunk, { stream: true });
        for (;;) {
          const newline = pending.indexOf('\n');
          if (newline < 0) break;
          const line = pending.slice(0, newline).replace(/\r$/, '');
          pending = pending.slice(newline + 1);
          await handle(line);
        }
      }
      if (pending.trim()) await handle(pending.trim());
    };

    /**
     * Interpreter: hear the sentence in its speaker's language, translate it with Translate's spoken-length prompt
     * (streamed, so the first sentence is spoken while the rest is still being written), nothing remembered.
     */
    const interpretTurn = async (typed: string): Promise<void> => {
      if (!interp) return;
      let text = typed;
      let detected: string | null = null;
      if (audio && !text) {
        const language = interp.speaker === 'auto' ? '' : interp.speaker === 'them' ? interp.to : interp.from;
        const heard = await this.run(principal, 'stt', { audio: { base64: audio }, format: 'pcm_s16le_16k', language }, { worker: 'voice', signal: stop.signal, timeoutMs: 60_000 });
        text = String(heard.params.result.text ?? '').trim();
        detected = typeof heard.params.result.language === 'string' ? heard.params.result.language : null;
        this.drop(heard);
        timings.heard = elapsed();
      }
      if (!text) {
        await out(event({ type: 'nothing' }));
        return;
      }
      direction = interpretDirection(interp, detected);
      const source = direction === 'me' ? interp.from : interp.to;
      const target = direction === 'me' ? interp.to : interp.from;
      const speech = direction === 'them' && !interp.speak_back ? null : voiceFor(direction);
      await out(event({ type: 'user', text, speaker: direction, language: source, into: target, voice: speech ? speech.label : null }));
      if (!this.llmLoaded()) await out(event({ type: 'notice', text: 'The language model is starting up. The first translation can take a few minutes; after that it is quick.' }));
      const [system, user] = speechMessages(text, target, source);
      const body = {
        stream: true,
        max_tokens: Math.min(1500, 200 + text.length * 2),
        temperature: 0.3,
        top_p: 0.95,
        messages: [
          { role: 'system', content: `${system!.content} This is one turn of a live conversation being interpreted: translate exactly what the speaker said and never answer it, explain it or add to it.` },
          user,
        ],
        chat_template_kwargs: { enable_thinking: false },
      };
      const cut = interp.sentences ? new Sentences() : null;
      const before = raw.v.length;
      await this.withLlm(async () => {
        if (stop.signal.aborted) return;
        await this.llmFree();
        timings.asked = elapsed();
        await streamReply(body, cut, false);
      });
      const rest = cut ? cut.rest() : raw.v.slice(before);
      if (rest.trim()) await sentences.put([speakable(rest), mood]);
    };

    const brain = async (): Promise<void> => {
      try {
        if (say) {
          await sentences.put([speakable(say), mood]);
          return;
        }
        let text = (typeof input.text === 'string' ? input.text : '').trim();
        let heardTone: Record<string, number> = {};
        if (interp) {
          await interpretTurn(text);
          return;
        }
        if (audio) {
          const pcm = Buffer.from(audio, 'base64');
          if (pcm.length >= 16000 * 2 * 2) {
            // kept so a voice can be made from this call (at most 90 s)
            session.spoke.push(pcm.subarray(0, 16000 * 2 * 30));
            while (session.spoke.reduce((sum, clip) => sum + clip.length, 0) > 16000 * 2 * 90) session.spoke.shift();
          }
          const heard = await this.run(principal, 'stt', { audio: { base64: audio }, format: 'pcm_s16le_16k', language: String(s.listen_language ?? '') }, { worker: 'voice', signal: stop.signal, timeoutMs: 60_000 });
          text = String(heard.params.result.text ?? '').trim();
          heardTone = isRecord(heard.params.result.tone) ? (heard.params.result.tone as Record<string, number>) : {};
          this.drop(heard);
          timings.heard = elapsed();
        }
        const notes: string[] = [];
        let pictures: string[] = [];
        const pending = session.glance;
        session.glance = null;
        if (greet) {
          text = '(The call has just connected. Greet the user the way your role would and start the conversation.)';
          pictures = s.see_user ? images.slice(-1) : [];
        } else if (!text) {
          await out(event({ type: 'nothing' }));
          return;
        } else {
          await out(event({ type: 'user', text }));
          if (audio && s.hear_tone) {
            const tone = S.describeTone(heardTone, text, session.tone);
            if (tone) {
              notes.push(`[Their voice: ${tone}]`);
              if (s.show_seen) await out(event({ type: 'noticed', sense: 'heard', text: tone }));
            }
          }
          if (S.wantsCarefulLook(s, text, !audio) && images.length) {
            pictures = images.slice(-Math.trunc(Number(s.careful_frames)));
            if (pictures.length > 1) notes.push('[The camera pictures are in time order, taken while they spoke; the last one is now]');
          } else if (pending !== null) {
            // a glance that is nearly done is worth a short wait; a slow one is dropped (but never cancelled)
            const seen = await Promise.race([pending.result.catch(() => ''), sleep(1000).then(() => '')]);
            if (seen) {
              notes.unshift(`[You see on their camera: ${seen}]`);
              if (s.show_seen) await out(event({ type: 'noticed', sense: 'saw', text: seen }));
            }
            timings.looked = elapsed();
          }
        }
        const said = [...notes, text].join('\n');
        userText = said;
        const [system, budget] = S.buildPrompt(s);
        const history = historyFor(session, s);
        if (!this.llmLoaded()) await out(event({ type: 'notice', text: 'The language model is starting up. The first answer can ' + 'take a few minutes; after that it is quick.' }));
        let content: unknown = said;
        if (pictures.length) {
          if (s.show_seen && !greet) await out(event({ type: 'noticed', sense: 'saw', text: 'looking carefully at the camera' }));
          content = [{ type: 'text', text: said }, ...pictures.map((picture) => ({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + picture } }))];
        }
        const body = {
          stream: true,
          max_tokens: budget,
          temperature: S.pyRound(0.2 + Number(s.creativity) / 100, 2),
          top_p: 0.95,
          messages: [{ role: 'system', content: system }, ...history, { role: 'user', content }],
          chat_template_kwargs: { enable_thinking: false },
        };
        const cut = new Sentences();
        await this.withLlm(async () => {
          if (stop.signal.aborted) return;
          await this.llmFree();
          timings.asked = elapsed();
          await streamReply(body, cut);
        });
        if (cut.buf.trim()) await sentences.put([speakable(cut.rest()), mood]);
      } finally {
        await sentences.put(null);
      }
    };

    const mouth = async (): Promise<void> => {
      try {
        for (;;) {
          const item = await sentences.get();
          if (item === null) break;
          const [text, variant] = item;
          if (!WORD.test(text)) continue;
          let params = S.ttsParams(s, text.slice(0, 1200));
          let sample = s.engine === 'chatterbox' ? this.samplePath(principal, s.sample) : null;
          let slow: NodeJS.Timeout | null = null;
          if (interp) {
            // The other person's words are captions only when they are not to be said aloud.
            if (direction === 'them' && !interp.speak_back) continue;
            const speech = voiceFor(direction);
            if (!speech) throw new Error(`No voice of the avatar speaks ${languageName(direction === 'me' ? interp.to : interp.from)}`);
            const { voice2: _voice2, blend: _blend, ...own } = params;
            params = { ...own, engine: speech.engine, ...(speech.voice ? { voice: speech.voice } : {}), ...(speech.language_id ? { language_id: speech.language_id } : {}) };
            sample = speech.cloned ? this.samplePath(principal, s.sample) : null;
            // Chatterbox Multilingual is loaded on its first sentence (about half a minute): say so instead of a silence.
            if (speech.engine === 'chatterbox_mtl') slow = setTimeout(() => void out(event({ type: 'notice', text: `The ${languageName(speech.language_id ?? '')} voice is loading. The first sentence takes about half a minute; after that it is quick.` })).catch(() => undefined), 6000);
          }
          let pcm: Buffer | null = null;
          let job: JobRecord;
          try {
            job = await this.run(principal, 'tts', { ...params, sample: sample ? { path: sample } : '', stream_pcm: true }, {
              worker: 'voice',
              signal: stop.signal,
              timeoutMs: 120_000,
              onEvent: (workerEvent) => {
                if (workerEvent.type === 'preview' && workerEvent.kind === 'audio' && typeof workerEvent.data === 'string') pcm = Buffer.from(workerEvent.data, 'base64');
              },
            });
          } catch (error) {
            throw new Error((errorMessage(error) || 'The voice could not be made').slice(0, 200));
          } finally {
            if (slow) clearTimeout(slow);
          }
          if (pcm === null) {
            // No inline PCM (a development stand-in): the WAV body, or a short silence.
            const wav = this.jobs.file(job, 'speech.wav');
            pcm = wav ? readFileSync(wav).subarray(44) : Buffer.alloc(24000);
          }
          this.drop(job);
          once('voiced');
          await audioQ.put([text, pcm, variant]);
        }
      } finally {
        await audioQ.put(null);
      }
    };

    const face = async (): Promise<void> => {
      let seg = 0;
      let cursor: number | null = null;
      for (;;) {
        const item = await audioQ.get();
        if (item === null) break;
        const [text, pcm, variant] = item;
        if (interp && direction === 'them') {
          // The other person's words in your language: sound and caption only. It is your face, not theirs.
          await out(event({ type: 'seg', id: seg, text, frames: 0, start: 0, cycle: 1, sr: 24000, rate: Math.round(this.rate * 10) / 10, variant: 'neutral', speaker: 'them' }));
          await out(tlv('A', Buffer.concat([u32(seg), pcm])));
          audioSeconds += pcm.length / 48000;
          spoken.push(text);
          seg += 1;
          continue;
        }
        // start where the idle loop will be when these frames reach the screen
        if (cursor === null) cursor = reqCursor + Math.trunc(((performance.now() - t0) / 1000 + 0.45) * FPS);
        const segment = seg;
        let frames = 0;
        let got = 0;
        let started: number | null = null;
        // Frames are relayed in the order they arrive; the chain keeps that order through back-pressure.
        let chain: Promise<void> = Promise.resolve();
        const relay = (task: () => Promise<void>): void => {
          chain = chain.then(task).catch(() => undefined);
        };
        const header = (head: Record<string, unknown>): void => {
          if (started !== null) return;
          frames = Number(head.frames ?? 0) || 0;
          started = performance.now();
          relay(async () => {
            await out(event({ type: 'seg', id: segment, text, frames, start: head.start ?? 0, cycle: head.cycle ?? 1, sr: 24000, rate: Math.round(this.rate * 10) / 10, variant: head.variant ?? 'neutral' }));
            await out(tlv('A', Buffer.concat([u32(segment), pcm])));
          });
        };
        let job: JobRecord;
        try {
          job = await this.run(principal, 'speak', { look_dir: checked.lookDir, variant, sr: 24000, start: cursor, size: Math.trunc(Number(s.size)) || 0, quality: Math.trunc(Number(s.picture_quality)), audio: { base64: pcm.toString('base64') } }, {
            signal: stop.signal,
            timeoutMs: 300_000,
            onEvent: (workerEvent) => {
              if (workerEvent.type !== 'preview') return;
              if (workerEvent.kind === 'header') header(workerEvent);
              else if (workerEvent.kind === 'frame' && typeof workerEvent.data === 'string') {
                // (A development stand-in sends frames without a header.)
                header({ frames: 0, start: (cursor ?? 0) % 150, cycle: 150, variant });
                const index = typeof workerEvent.index === 'number' ? workerEvent.index : got;
                const jpeg = Buffer.from(workerEvent.data, 'base64');
                got += 1;
                once('seen');
                relay(() => out(tlv('V', Buffer.concat([u32(segment), u32(index), jpeg]))));
              }
            },
          });
        } catch (error) {
          await chain;
          throw new Error(`The face could not be animated: ${errorMessage(error).slice(0, 200)}`);
        }
        header(job.params.result);
        await chain;
        if (frames === 0) frames = Number(job.params.result.frames ?? got) || got;
        this.drop(job);
        if (started !== null && got > 12) this.rate = 0.7 * this.rate + 0.3 * Math.min(60, got / Math.max(0.05, (performance.now() - (started as number)) / 1000));
        audioSeconds += pcm.length / 48000;
        spoken.push(text);
        cursor += frames;
        seg += 1;
      }
    };

    try {
      const tasks = [brain(), mouth(), face()];
      try {
        await Promise.all(tasks);
        if (!signal.aborted) {
          raw.whole = true;
          timings.done = elapsed();
          this.ctx.log.info({ turn: { ...timings, ...(interp ? { interpret: `${interp.from}-${interp.to}`, speaker: direction, own_voice: interp.voice === 'mine' } : {}), voice: s.engine, camera: Boolean(s.see_user), pictures: images.length, spoke: Boolean(audio), history: session.messages.length, reply_chars: raw.v.length } }, 'turn');
          await out(event({ type: 'done', timings }));
        }
      } catch (error) {
        failed = !signal.aborted;
        if (failed) {
          this.ctx.log.warn({ error: errorMessage(error) }, 'avatar turn failed');
          await out(event({ type: 'error', message: errorMessage(error).slice(0, 300) })).catch(() => undefined);
        }
      } finally {
        stop.abort();
        await Promise.allSettled(tasks);
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      this.lastTurn = nowS();
      if (userText !== null && !say && (spoken.length > 0 || !greet)) {
        // Remember what was actually said, even if the user cut in. A reply spoken to the end is kept exactly as the
        // model wrote it, so the next prompt starts with text the model has already read.
        const saidAll = raw.whole && raw.v.trim() ? raw.v.trim() : spoken.join(' ');
        session.messages.push({ role: 'user', content: userText }, { role: 'assistant', content: saidAll || '(interrupted before speaking)' });
      }
      if (session.messages.length > 400) {
        session.messages.splice(0, 200);
        session.start = Math.max(0, (session.start ?? 0) - 200);
      }
      for (const [key, entry] of this.sessions) if (nowS() - entry.t > 7200) this.sessions.delete(key);
      // Usage: one event per exchange that asked for speech (the legacy stack recorded none for the avatar).
      if (spoken.length > 0 || failed) {
        try {
          this.ctx.usage.recordEvent({ key_id: principal.kind === 'key' ? principal.key.id : null, user_id: principal.kind === 'session' ? principal.user.id : null, kind: 'avatar', model: this.model, request_id: `avt_turn_${randomId(12)}`, jobs: 1, units: Math.round(audioSeconds * 100) / 100, failed });
        } catch (error) {
          this.ctx.log.warn({ error: errorMessage(error) }, 'could not record avatar usage');
        }
      }
    }
  }
}

/** Every call the legacy page (`ai3d/avatar/ui/app.js`) makes, relative to `/avatar/`; the conformance test walks it. */
export const AVATAR_UI_CALLS: readonly [method: RouteDef['method'], path: string][] = [
  ['GET', 'api/schema'],
  ['GET', 'api/state'],
  ['POST', 'api/power'],
  ['GET', 'api/presets'],
  ['POST', 'api/presets'],
  ['DELETE', 'api/presets/:preset'],
  ['GET', 'api/looks/:look/poster'],
  ['GET', 'api/looks/:look/idle'],
  ['POST', 'api/looks'],
  ['DELETE', 'api/looks/:look'],
  ['POST', 'api/looks/:look/prepare'],
  ['GET', 'api/voices'],
  ['POST', 'api/voices'],
  ['POST', 'api/voices/from-call'],
  ['DELETE', 'api/voices/:voice'],
  ['POST', 'api/observe'],
  ['POST', 'api/turn'],
  ['POST', 'api/reset'],
];

/**
 * Avatar routes: the legacy paths under `/avatar/api/*` on `full` listeners (where the old front door served them;
 * errors as `{"detail"}`), and the same operations under `/v1/avatars/*` on the API listeners. Scope `avatar`.
 */
export function avatarRoutes(api: Api, avatar: AvatarService): RouteDef[] {
  const routes: RouteDef[] = [];
  const body = (rc: RouteContext): Record<string, unknown> => (isRecord(rc.req.body) ? rc.req.body : {});
  const param = (rc: RouteContext, name: string): string => (rc.req.params as Record<string, string | undefined>)[name] ?? '';
  const upload = (rc: RouteContext, fallbackName: string): { file: Buffer; filename: string; name: string } => {
    const type = rc.req.headers['content-type'] ?? '';
    if (!Buffer.isBuffer(rc.req.body) || !/^multipart\/form-data/i.test(type)) throw new ApiError(422, 'invalid_request', 'Send the file as multipart field "file"');
    const parts = parseMultipart(rc.req.body, type);
    const file = parts.files.find((part) => part.field === 'file');
    if (!file) throw new ApiError(422, 'invalid_request', 'Send the file as multipart field "file"');
    return { file: file.bytes, filename: file.filename, name: parts.fields.name ?? fallbackName };
  };
  const surfaces: { prefix: string; profiles: readonly ProfileSelector[]; legacy: boolean }[] = [
    { prefix: '/avatar/api', profiles: ['full'], legacy: true },
    { prefix: '/v1/avatars', profiles: API_PROFILES, legacy: false },
  ];
  for (const surface of surfaces) {
    const add = (method: RouteDef['method'], path: string, handler: (rc: RouteContext, principal: Principal) => unknown | Promise<unknown>, options: { bodyLimit?: number; generation?: boolean } = {}): void => {
      if (!surface.legacy) {
        // One scope, declared: the registry authenticates, and its authorization tests cover the route.
        routes.push({ method, path: `${surface.prefix}${path}`, profiles: surface.profiles, auth: { scope: 'avatar' }, bodyLimit: options.bodyLimit, generation: options.generation, handler: (rc) => handler(rc, rc.principal as Principal) });
        return;
      }
      routes.push({
        method,
        path: `${surface.prefix}${path}`,
        profiles: surface.profiles,
        // The legacy page expects FastAPI's `{"detail": ...}` for every refusal, a bad key included.
        auth: { scope: 'avatar' },
        renderError: (error) => ({ body: { detail: error.status === 401 ? 'A valid API key with the avatar scope is required' : error.message } }),
        bodyLimit: options.bodyLimit,
        generation: options.generation,
        handler: (rc) => handler(rc, rc.principal as Principal),
      });
    };
    add('GET', '/schema', () => ({ groups: S.SCHEMA, defaults: S.DEFAULTS }));
    // Interpreter: the languages each kind of voice speaks, and what each stage costs (docs/INTERPRETER.md).
    if (!surface.legacy) add('GET', '/interpret', () => interpretOptions());
    add('GET', '/state', (_rc, who) => avatar.stateView(who));
    add('POST', '/power', (rc, who) => {
      const on = body(rc).on;
      if (typeof on !== 'boolean') throw new ApiError(422, 'invalid_request', 'on must be true or false');
      if (on) avatar.on(who);
      else {
        // Turning it off ends every user's call: an admin's decision (it also turns itself off when idle).
        if (!isAdmin(who)) throw new ApiError(403, 'forbidden', 'Only an admin can turn the avatar off');
        avatar.off('Turned off');
      }
      return avatar.view();
    });
    add('GET', '/presets', (_rc, who) => ({ presets: avatar.presets(who) }));
    add('POST', '/presets', (rc, who) => {
      refuseInIncognito(rc, 'A saved character');
      return avatar.savePreset(who, body(rc).name, body(rc).settings);
    });
    add('DELETE', '/presets/:preset', (rc, who) => {
      avatar.deletePreset(who, param(rc, 'preset'));
      return { ok: true };
    });
    add('GET', '/looks/:look/poster', (rc, who) => sendFile(rc, avatar.poster(who, param(rc, 'look')), { cacheControl: 'private, max-age=60' }));
    add('GET', '/looks/:look/idle', (rc, who) => sendFile(rc, avatar.idle(who, param(rc, 'look'), (rc.req.query as Record<string, string>).variant ?? 'neutral'), { mime: 'video/mp4', cacheControl: 'no-cache' }));
    add('POST', '/looks', (rc, who) => {
      refuseInIncognito(rc, 'A saved look');
      const sent = upload(rc, 'My look');
      return avatar.addLook(who, sent.file, sent.filename, sent.name);
    }, { bodyLimit: 130 * 1024 * 1024 });
    add('DELETE', '/looks/:look', (rc, who) => {
      avatar.deleteLook(who, param(rc, 'look'));
      return { ok: true };
    });
    add('POST', '/looks/:look/prepare', (rc, who) => avatar.prepare(who, param(rc, 'look'), body(rc)));
    add('GET', '/voices', (_rc, who) => avatar.voices(who));
    add('POST', '/voices', (rc, who) => {
      refuseInIncognito(rc, 'A saved voice');
      const sent = upload(rc, 'My voice');
      return avatar.addVoice(who, sent.file, sent.name);
    }, { bodyLimit: 45 * 1024 * 1024 });
    add('POST', '/voices/from-call', (rc, who) => {
      refuseInIncognito(rc, 'A saved voice');
      return avatar.voiceFromCall(who, body(rc));
    });
    add('DELETE', '/voices/:voice', (rc, who) => {
      avatar.deleteVoice(who, param(rc, 'voice'));
      return { ok: true };
    });
    add('POST', '/observe', (rc, who) => avatar.observe(who, body(rc)));
    add('POST', '/reset', (rc, who) => {
      avatar.reset(who, body(rc).session);
      return { ok: true };
    });
    add('POST', '/turn', async (rc, who) => {
      const input = body(rc);
      const checked = avatar.checkTurn(who, input);
      rc.reply.hijack();
      const res = rc.reply.raw;
      // text/event-stream so that proxies in front (Cloudflare) pass every chunk on at once instead of buffering;
      // the body is the binary frame stream, not SSE.
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
      const abort = new AbortController();
      res.on('close', () => abort.abort());
      const write = (frame: Buffer): void | Promise<void> => {
        if (res.writableEnded || res.destroyed) return;
        if (res.write(frame)) return;
        // A slow client: wait for it (the legacy stream was bounded the same way).
        return new Promise<void>((resolve) => {
          const done = (): void => {
            res.off('drain', done);
            res.off('close', done);
            resolve();
          };
          res.once('drain', done);
          res.once('close', done);
        });
      };
      await avatar.turn(who, input, checked, write, abort.signal);
      if (!res.writableEnded) res.end();
      return undefined;
    }, { bodyLimit: 16 * 1024 * 1024, generation: true });
  }
  routes.push({ method: 'GET', path: '/avatar/health', profiles: ['full'], auth: 'public', handler: () => avatar.health() });
  return routes;
}
