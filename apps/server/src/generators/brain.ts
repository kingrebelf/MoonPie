import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  BRAIN_ROUTES, BRAIN_SOURCE_WORDS, brainLookPrompt, brainWordsPrompt, cleanAutoTag, collectionNameFor, cosine, coverage, duplicateGroups, likeness, meaningWords, parseBrainAnswer,
  queryWords, stemWord, foldWords,
  type BrainCollectionSuggestion, type BrainDuplicateGroup, type BrainItem, type BrainReel, type BrainResult, type BrainSearchResponse, type BrainSource, type BrainStatus,
  type BrainSuggestions, type BrainWhy, type JobKind, type LlmModel,
} from '@moonpie/shared';
import { principalActor, type Principal } from '../auth/principal.js';
import { JOB_NOT_HIDDEN } from '../db/job-sql.js';
import { ApiError } from '../http/errors.js';
import { API_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import { randomId } from '../util/crypto.js';
import { errorMessage, isRecord, nowS } from '../util/misc.js';
import type { Api } from './api.js';
import { audioFile, listenClip, lookPicture, makeReel, pictureFile, pictureHash, stillFile, videoFile, type ReelPart } from './brain-media.js';
import { sendFile, type GeneratorsConfig } from './files.js';
import type { JobRecord } from './jobs.js';
import { cleanTag, type MediaLibrary } from './library.js';

/**
 * Library Brain (docs/LIBRARY-BRAIN.md): search the Library by describing what you are after.
 *
 * Two passes fill the index, both in the background:
 *  1. Words (CPU, at once): every finished Library result gets a row with the words it already has (its prompt, the
 *     text of speech, lyrics, a transcript) and, for a picture, a fingerprint for the duplicate check.
 *  2. Looking (a language model, in idle moments): a vision model is shown the picture, a sheet of video frames or the
 *     3D preview and writes a description and tags; results that are only words are summed up and tagged from them;
 *     a song without lyrics is transcribed first when the voice worker is in memory. Every such call is a `batch`
 *     class request of the result's owner, one at a time, and (by default) only while the model is loaded already and
 *     has a free slot, so nobody waits for it and no model is loaded for it.
 *
 * Everything sits in a full-text index (SQLite FTS5 with a stemmer). An embeddings model is optional
 * (`generators.library_brain.embeddings`): with one, descriptions are also embedded and search and "more like this" go
 * by meaning too. Without one, likeness is shared tags, shared description words and the picture fingerprints.
 *
 * Rules that hold everywhere: tags the indexer writes live in their own table and never touch a person's tags; a tag a
 * person removed is not written again; a description a person edited is never overwritten; incognito results are
 * never seen (they have no row in `jobs`); an account can switch the looking off for its own results and have what was
 * written forgotten; a search only ever reads the caller's own Library.
 */

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS brain_items (
    job_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'waiting',
    description TEXT NOT NULL DEFAULT '',
    description_by TEXT,
    source TEXT,
    heard TEXT NOT NULL DEFAULT '',
    phash TEXT,
    model TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    created_at REAL NOT NULL,
    looked_at REAL
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS brain_items_state ON brain_items(state, created_at);
  CREATE TABLE IF NOT EXISTS brain_tags (
    job_id TEXT NOT NULL,
    tag TEXT NOT NULL,
    PRIMARY KEY (job_id, tag)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS brain_tags_tag ON brain_tags(tag);
  CREATE TABLE IF NOT EXISTS brain_removed_tags (
    job_id TEXT NOT NULL,
    tag TEXT NOT NULL,
    PRIMARY KEY (job_id, tag)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS brain_vectors (
    job_id TEXT PRIMARY KEY,
    model TEXT NOT NULL,
    vec BLOB NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS brain_prefs (
    owner TEXT PRIMARY KEY,
    look INTEGER NOT NULL DEFAULT 1,
    weekly_reel INTEGER NOT NULL DEFAULT 0,
    reel_state TEXT NOT NULL DEFAULT 'none',
    reel_at REAL,
    reel_items INTEGER NOT NULL DEFAULT 0,
    reel_seconds REAL,
    reel_error TEXT
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS brain_dismissed (
    owner TEXT NOT NULL,
    key TEXT NOT NULL,
    PRIMARY KEY (owner, key)
  ) WITHOUT ROWID;
`;
const FTS = `
  CREATE VIRTUAL TABLE IF NOT EXISTS brain_fts USING fts5(
    prompt, description, tags, heard, job_id UNINDEXED,
    tokenize = 'porter unicode61 remove_diacritics 2'
  );
`;

const JOB_ID = /^[a-z0-9]{3}_[A-Za-z0-9]{8,40}$/;
/** Kinds whose results have something to look at. */
const VISUAL: readonly JobKind[] = ['image', 'cutout', '3d', 'video', 'avatar'];
const HEARD_MAX = 6000;
const LISTEN_TIMEOUT_MS = 180_000;
const LOOK_TIMEOUT_MS = 180_000;
const WEEK_S = 7 * 86400;

interface ItemRow {
  job_id: string;
  kind: JobKind;
  state: 'waiting' | 'looked' | 'failed';
  description: string;
  description_by: 'model' | 'you' | null;
  source: BrainSource | null;
  heard: string;
  phash: string | null;
  model: string | null;
  attempts: number;
  error: string | null;
  created_at: number;
  looked_at: number | null;
  [key: string]: unknown;
}

interface PrefsRow {
  owner: string;
  look: number;
  weekly_reel: number;
  reel_state: BrainReel['state'];
  reel_at: number | null;
  reel_items: number;
  reel_seconds: number | null;
  reel_error: string | null;
  [key: string]: unknown;
}

const placeholders = (count: number): string => Array.from({ length: count }, () => '?').join(',');
const bad = (message: string, param?: string): ApiError => new ApiError(422, 'invalid_request', message, param ? { param } : {});
const str = (value: unknown): string => (typeof value === 'string' ? value : '');

/** The words a result already has, apart from its prompt: what is said or sung in it. */
export function heardOf(record: Pick<JobRecord, 'kind' | 'params'>): string {
  const { public: pub, result } = record.params;
  const parts = [str(result.lyrics) || str(pub.lyrics), str(pub.input), str(pub.text), str(pub.script), str(result.text), str(result.transcript)];
  const seen = new Set<string>();
  return parts
    .map((part) => part.replace(/\s+/g, ' ').trim())
    .filter((part) => part.length > 0 && (seen.has(part) ? false : (seen.add(part), true)))
    .join('\n')
    .slice(0, HEARD_MAX);
}

export const promptOf = (record: Pick<JobRecord, 'params'>): string => str(record.params.public.prompt).slice(0, 4000);

function vectorBlob(values: readonly number[]): Buffer {
  const array = new Float32Array(values);
  return Buffer.from(array.buffer, array.byteOffset, array.byteLength);
}

function blobVector(blob: Uint8Array): Float32Array {
  const copy = new Uint8Array(blob);
  return new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4));
}

export class LibraryBrain {
  /** False when this SQLite has no FTS5: the Brain is then unavailable, nothing else changes. */
  readonly available: boolean;
  private timer: NodeJS.Timeout | null = null;
  private passing: Promise<unknown> | null = null;
  private stopped = false;
  private readonly abort = new AbortController();
  /** Why the last pass could not look (shown on the page), or '' when it could. */
  private waitingNote = '';
  private readonly reels = new Set<string>();

  constructor(
    readonly api: Api,
    readonly library: MediaLibrary,
    private readonly config: () => GeneratorsConfig,
  ) {
    let ok = true;
    try {
      this.db.exec(SCHEMA);
      this.db.exec(FTS);
    } catch {
      ok = false;
    }
    this.available = ok;
  }

  private get ctx() {
    return this.api.ctx;
  }

  private get db() {
    return this.api.ctx.db;
  }

  private get jobs() {
    return this.api.jobs;
  }

  get settings(): GeneratorsConfig['library_brain'] {
    return this.config().library_brain;
  }

  private requireOn(): void {
    if (!this.available) throw new ApiError(503, 'model_unavailable', 'Library Brain needs SQLite with full-text search (FTS5), which this server does not have');
    if (!this.settings.enabled) throw new ApiError(503, 'model_unavailable', 'Library Brain is turned off on this server (generators.library_brain.enabled)');
  }

  // ---- whose is it ---------------------------------------------------------------------------------------------

  /** The account a caller's preferences are kept under: its user, or the key itself when no account stands behind it. */
  ownerOf(principal: Principal): string {
    const account = this.ctx.accounts.ofPrincipal(principal);
    return account ? `user:${account.id}` : principalActor(principal);
  }

  /** The principal a result is looked at as (its owner; the server's owner for results nobody stands behind). */
  private principalOfJob(record: JobRecord): Principal | null {
    if (record.userId) {
      const user = this.ctx.users.get(record.userId);
      return user && !user.disabled ? { kind: 'session', user, sessionHash: '', csrf: '', expiresAt: 0 } : null;
    }
    if (record.keyId) {
      const key = this.ctx.keys.get(record.keyId);
      return key && this.ctx.keys.usable(key) ? { kind: 'key', key: this.ctx.keys.cap(key) } : null;
    }
    const owner = this.ctx.users.list().find((user) => user.role === 'owner' && !user.disabled);
    return owner ? { kind: 'session', user: owner, sessionHash: '', csrf: '', expiresAt: 0 } : null;
  }

  private prefs(owner: string): PrefsRow {
    return this.db.get<PrefsRow>('SELECT * FROM brain_prefs WHERE owner = ?', owner) ?? { owner, look: 1, weekly_reel: 0, reel_state: 'none', reel_at: null, reel_items: 0, reel_seconds: null, reel_error: null };
  }

  private setPrefs(owner: string, patch: Partial<Omit<PrefsRow, 'owner'>>): PrefsRow {
    const next = { ...this.prefs(owner), ...patch };
    this.db.run(
      `INSERT INTO brain_prefs (owner, look, weekly_reel, reel_state, reel_at, reel_items, reel_seconds, reel_error) VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(owner) DO UPDATE SET look = excluded.look, weekly_reel = excluded.weekly_reel, reel_state = excluded.reel_state, reel_at = excluded.reel_at, reel_items = excluded.reel_items, reel_seconds = excluded.reel_seconds, reel_error = excluded.reel_error`,
      owner, next.look, next.weekly_reel, next.reel_state, next.reel_at, next.reel_items, next.reel_seconds, next.reel_error,
    );
    return next;
  }

  /** `WHERE` parts for "a finished result of the caller's own Library". */
  private mine(principal: Principal): { where: string; args: (string | number)[]; kinds: JobKind[] } {
    const kinds = this.library.kindsFor(principal);
    if (!kinds.length) return { where: '0', args: [], kinds };
    const { where, args } = this.library.scope(principal, kinds, 'me');
    return { where: [...where, "j.state = 'succeeded'"].join(' AND '), args, kinds };
  }

  /** The caller's own Library result behind `id`, or a 404. */
  private own(principal: Principal, id: string): JobRecord {
    const mine = this.mine(principal);
    const row = JOB_ID.test(id) ? this.db.get<{ id: string }>(`SELECT j.id FROM jobs j WHERE j.id = ? AND ${mine.where}`, id, ...mine.args) : undefined;
    const record = row ? this.jobs.get(row.id) : null;
    if (!record) throw new ApiError(404, 'not_found', 'No such result in your Library');
    return record;
  }

  // ---- the index -----------------------------------------------------------------------------------------------

  private tagsOf(jobId: string): string[] {
    return this.db.all<{ tag: string }>('SELECT tag FROM brain_tags WHERE job_id = ? ORDER BY tag', jobId).map((row) => row.tag);
  }

  private tagsOfMany(ids: readonly string[]): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (let start = 0; start < ids.length; start += 400) {
      const chunk = ids.slice(start, start + 400);
      for (const row of this.db.all<{ job_id: string; tag: string }>(`SELECT job_id, tag FROM brain_tags WHERE job_id IN (${placeholders(chunk.length)}) ORDER BY tag`, ...chunk)) {
        out.set(row.job_id, [...(out.get(row.job_id) ?? []), row.tag]);
      }
    }
    return out;
  }

  private itemsOfMany(ids: readonly string[]): Map<string, ItemRow> {
    const out = new Map<string, ItemRow>();
    for (let start = 0; start < ids.length; start += 400) {
      const chunk = ids.slice(start, start + 400);
      for (const row of this.db.all<ItemRow>(`SELECT * FROM brain_items WHERE job_id IN (${placeholders(chunk.length)})`, ...chunk)) out.set(row.job_id, row);
    }
    return out;
  }

  /** Write the full-text row of a result again from what is stored about it. */
  private reindex(jobId: string, prompt?: string): void {
    const item = this.db.get<ItemRow>('SELECT * FROM brain_items WHERE job_id = ?', jobId);
    const old = this.db.get<{ prompt: string }>('SELECT prompt FROM brain_fts WHERE job_id = ?', jobId);
    this.db.run('DELETE FROM brain_fts WHERE job_id = ?', jobId);
    if (!item) return;
    this.db.run('INSERT INTO brain_fts (prompt, description, tags, heard, job_id) VALUES (?,?,?,?,?)', prompt ?? old?.prompt ?? '', item.description, this.tagsOf(jobId).join(', '), item.heard, jobId);
  }

  private forgetJob(jobId: string): void {
    for (const table of ['brain_items', 'brain_tags', 'brain_removed_tags', 'brain_vectors', 'brain_fts']) this.db.run(`DELETE FROM ${table} WHERE job_id = ?`, jobId);
  }

  /**
   * Pass 1: rows for finished Library results that have none yet (their words, and a fingerprint for pictures), and no
   * rows for results that are gone. Returns how many were added.
   */
  async indexWords(limit = 200): Promise<number> {
    if (!this.available || !this.settings.enabled) return 0;
    const fresh = this.db.all<{ id: string }>(
      `SELECT j.id FROM jobs j LEFT JOIN brain_items b ON b.job_id = j.id
       WHERE b.job_id IS NULL AND j.state = 'succeeded' AND j.kind != 'train' AND ${JOB_NOT_HIDDEN.replace(/params/g, 'j.params')}
       ORDER BY j.created_at DESC LIMIT ?`,
      limit,
    );
    let added = 0;
    for (const { id } of fresh) {
      if (this.stopped) break;
      const record = this.jobs.get(id);
      if (!record) continue;
      const picture = pictureFile(this.jobs, record);
      const phash = picture ? await pictureHash(picture).catch(() => null) : null;
      this.db.transaction(() => {
        this.db.run('INSERT OR IGNORE INTO brain_items (job_id, kind, state, heard, phash, created_at) VALUES (?,?,?,?,?,?)', record.id, record.kind, 'waiting', heardOf(record), phash, record.createdAt);
        this.reindex(record.id, promptOf(record));
      });
      added += 1;
    }
    // Results deleted, hidden or no longer finished since they were indexed.
    const gone = this.db.all<{ job_id: string }>(
      `SELECT b.job_id FROM brain_items b LEFT JOIN jobs j ON j.id = b.job_id AND j.state = 'succeeded' AND ${JOB_NOT_HIDDEN.replace(/params/g, 'j.params')} WHERE j.id IS NULL LIMIT 500`,
    );
    if (gone.length) this.db.transaction(() => gone.forEach((row) => this.forgetJob(row.job_id)));
    return added;
  }

  // ---- looking ---------------------------------------------------------------------------------------------------

  private canSee(model: LlmModel): boolean {
    return (model.type === 'llama-server' && Boolean((model as { mmproj?: string | null }).mmproj)) || (model.type === 'external' && (model as { vision?: boolean }).vision === true);
  }

  private isLoaded(model: LlmModel): boolean {
    return this.ctx.replicas.endpoint(model.type === 'lora' ? (model as { base: string }).base : model.id) !== null;
  }

  /** The model that looks: the one set, else the default if it sees pictures, else a loaded one that does, else any. */
  lookModel(): LlmModel | null {
    const { models } = this.ctx;
    const named = this.settings.model ? models.get(this.settings.model) : undefined;
    if (named && !named.embeddings) return named;
    const seeing = models.list().filter((model) => !model.embeddings && this.canSee(model));
    const fallback = models.defaultModel();
    if (fallback && this.canSee(fallback)) return fallback;
    return seeing.find((model) => this.isLoaded(model)) ?? seeing[0] ?? null;
  }

  /** The model for results that are only words: the looking model, else the default chat model. */
  private wordsModel(): LlmModel | null {
    const model = this.lookModel() ?? this.ctx.models.defaultModel() ?? null;
    return model && !model.embeddings ? model : null;
  }

  /** Why nothing can be looked at now, or null when it can. */
  private blocked(model: LlmModel | null): string | null {
    if (!model) return 'No language model is set up to describe results.';
    if (!this.settings.only_when_loaded) return null;
    if (!this.isLoaded(model)) return `Waiting for ${model.label || model.id} to be in memory: the indexer never loads a model by itself.`;
    if (this.ctx.replicas.freeSlots(model.type === 'lora' ? (model as { base: string }).base : model.id) < 1) return `${model.label || model.id} is busy with people; the indexer waits for a free slot.`;
    return null;
  }

  private async ask(principal: Principal, model: LlmModel, content: unknown, maxTokens: number): Promise<string> {
    const admission = this.ctx.llm.admit(principal, model.id, 'batch');
    const result = await this.ctx.llm.runJson({
      admission,
      requestId: `req_brn${randomId(17)}`,
      route: BRAIN_ROUTES.status,
      kind: 'chat',
      body: { model: admission.model.id, messages: [{ role: 'user', content }], max_tokens: maxTokens, temperature: 0.2, chat_template_kwargs: { enable_thinking: false } },
      clientIp: null,
      signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(LOOK_TIMEOUT_MS)]),
    });
    const answer = (result.body as { choices?: { message?: { content?: unknown } }[] }).choices?.[0]?.message?.content;
    return typeof answer === 'string' ? answer : '';
  }

  /** A transcript of a result's sound, by the voice worker's speech-to-text (a hidden batch job, deleted afterwards). */
  private async listen(principal: Principal, record: JobRecord): Promise<string> {
    const model = this.config().voice_model;
    const { pool } = this.api;
    if (!pool.hasGenerator(model) || pool.unhealthyReason(model) || (this.settings.only_when_loaded && pool.capacity(model) < 1)) return '';
    const source = audioFile(this.jobs, record) ?? videoFile(this.jobs, record);
    const clip = source ? await listenClip(source) : null;
    if (!clip) return '';
    const job = this.jobs.submit({
      id: this.jobs.newId('voice'), kind: 'voice', model, op: 'stt',
      spec: { audio: { base64: clip.toString('base64') }, format: 'auto' },
      public: { op: 'transcription', bytes: clip.length },
      meta: { hidden: true, logical_op: 'stt', parent_id: record.id },
      principal, cls: 'batch',
    });
    try {
      const done = await this.jobs.wait(job.id, LISTEN_TIMEOUT_MS);
      return done.state === 'succeeded' ? str(done.params.result.text).replace(/\s+/g, ' ').trim().slice(0, HEARD_MAX) : '';
    } catch {
      if (this.jobs.isActive(job.id)) await this.jobs.cancel(job.id).catch(() => undefined);
      return '';
    } finally {
      const left = this.jobs.get(job.id);
      if (left && !this.jobs.isActive(left.id)) {
        try {
          this.jobs.remove(left);
        } catch {
          // gone already
        }
      }
    }
  }

  private async embed(principal: Principal, text: string, cls: 'batch' | undefined): Promise<{ model: string; vector: number[] } | null> {
    const name = this.settings.embeddings;
    const model = name ? this.ctx.models.get(name) : undefined;
    if (!model?.embeddings || !text.trim()) return null;
    if (cls === 'batch' && this.settings.only_when_loaded && !this.isLoaded(model)) return null;
    const admission = this.ctx.llm.admit(principal, model.id, cls);
    const result = await this.ctx.llm.runJson({
      admission, requestId: `req_brn${randomId(17)}`, route: BRAIN_ROUTES.search, kind: 'embeddings',
      body: { model: admission.model.id, input: text.slice(0, 2000) }, clientIp: null,
      signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(30_000)]),
    });
    const vector = (result.body as { data?: { embedding?: unknown }[] }).data?.[0]?.embedding;
    return Array.isArray(vector) && vector.length > 0 && vector.every((value) => typeof value === 'number') ? { model: model.id, vector: vector as number[] } : null;
  }

  /**
   * Look at one result and store what was learnt. Throws when the model could not be asked (the caller counts the
   * attempt); a result with nothing to look at and no words is marked as looked at, from its prompt alone.
   */
  async lookAt(record: JobRecord, principal: Principal): Promise<BrainItem> {
    const item = this.db.get<ItemRow>('SELECT * FROM brain_items WHERE job_id = ?', record.id);
    if (!item) throw new ApiError(404, 'not_found', 'This result is not indexed yet');
    const prompt = promptOf(record);
    const name = str(record.params.meta.name);
    let heard = item.heard;
    let source: BrainSource = 'prompt';
    let answer = '';
    let model: LlmModel | null = null;
    const picture = this.settings.look && VISUAL.includes(record.kind) ? await lookPicture(this.jobs, record, this.settings.image_px) : null;
    if (picture) {
      model = this.lookModel();
      if (!model || !this.canSee(model)) throw new Error('no model that can see pictures is set up');
      source = picture.what;
      answer = await this.ask(principal, model, [{ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${picture.jpeg.toString('base64')}` } }, { type: 'text', text: brainLookPrompt(picture.what, name || prompt) }], 500);
    } else {
      // Sound with no words of its own (an uploaded song, a clip): hear it first.
      if (!heard && (record.kind === 'music' || record.kind === 'voice') && record.params.public.instrumental !== true) {
        heard = await this.listen(principal, record);
      }
      const words = [name, prompt, heard].filter(Boolean).join('\n');
      if (words.replace(/\s+/g, ' ').length >= 24 && this.settings.look) {
        model = this.wordsModel();
        if (!model) throw new Error('no language model is set up');
        source = 'words';
        answer = await this.ask(principal, model, brainWordsPrompt(record.kind, words), 300);
      }
    }
    const parsed = parseBrainAnswer(answer);
    if (model && !parsed.description && parsed.tags.length === 0) throw new Error('the model gave no description');
    const removed = new Set(this.db.all<{ tag: string }>('SELECT tag FROM brain_removed_tags WHERE job_id = ?', record.id).map((row) => row.tag));
    const own = new Set(this.db.all<{ tag: string }>('SELECT tag FROM media_tags WHERE job_id = ?', record.id).map((row) => row.tag.toLowerCase()));
    const tags = parsed.tags.filter((tag) => !removed.has(tag) && !own.has(tag));
    const keepDescription = item.description_by === 'you';
    this.db.transaction(() => {
      // Deleted while it was being looked at: its rows must not come back.
      if (!this.db.get('SELECT 1 AS x FROM brain_items WHERE job_id = ?', record.id)) return;
      this.db.run(
        "UPDATE brain_items SET state = 'looked', description = ?, description_by = ?, source = ?, heard = ?, model = ?, error = NULL, looked_at = ? WHERE job_id = ?",
        keepDescription ? item.description : parsed.description, keepDescription ? 'you' : parsed.description ? 'model' : null, source, heard, model?.id ?? null, nowS(), record.id,
      );
      if (model) {
        this.db.run('DELETE FROM brain_tags WHERE job_id = ?', record.id);
        for (const tag of tags) this.db.run('INSERT OR IGNORE INTO brain_tags (job_id, tag) VALUES (?,?)', record.id, tag);
      }
      this.reindex(record.id, prompt);
    });
    // Meaning, when an embeddings model is set: never a reason to fail the look.
    try {
      const vector = await this.embed(principal, [name, parsed.description, tags.join(', '), prompt, heard.slice(0, 600)].filter(Boolean).join('. '), 'batch');
      if (vector) this.db.run('INSERT INTO brain_vectors (job_id, model, vec) VALUES (?,?,?) ON CONFLICT(job_id) DO UPDATE SET model = excluded.model, vec = excluded.vec', record.id, vector.model, vectorBlob(vector.vector));
    } catch (error) {
      this.ctx.log.debug({ err: errorMessage(error), job: record.id }, 'library brain: no embedding for a result');
    }
    return this.item(record.id);
  }

  /**
   * Pass 2: look at waiting results while the model is idle. Returns how many were looked at. `force`: do not wait for
   * the model to be in memory (a person asked for it).
   */
  async lookPass(options: { max?: number; force?: boolean } = {}): Promise<number> {
    if (!this.available || !this.settings.enabled) return 0;
    const settings = this.settings;
    const max = options.max ?? settings.per_pass;
    const off = new Set(this.db.all<{ owner: string }>('SELECT owner FROM brain_prefs WHERE look = 0').map((row) => row.owner));
    const candidates = this.db.all<ItemRow>("SELECT * FROM brain_items WHERE state = 'waiting' AND attempts < ? ORDER BY created_at DESC LIMIT ?", settings.max_attempts, max * 4 + 20);
    let looked = 0;
    let taken = 0;
    this.waitingNote = '';
    const next = async (): Promise<void> => {
      while (!this.stopped && taken < max) {
        const row = candidates.shift();
        if (!row) return;
        const record = this.jobs.get(row.job_id);
        const principal = record ? this.principalOfJob(record) : null;
        if (!record || !principal) continue;
        if (off.has(this.ownerOf(principal))) continue;
        if (!options.force) {
          const reason = this.blocked(VISUAL.includes(record.kind) ? this.lookModel() : this.wordsModel());
          if (reason) {
            this.waitingNote = reason;
            return;
          }
        }
        taken += 1;
        try {
          await this.lookAt(record, principal);
          looked += 1;
        } catch (error) {
          if (this.stopped) return;
          const attempts = row.attempts + 1;
          this.db.run('UPDATE brain_items SET attempts = ?, error = ?, state = ? WHERE job_id = ?', attempts, errorMessage(error).slice(0, 300), attempts >= settings.max_attempts ? 'failed' : 'waiting', row.job_id);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, settings.concurrency) }, () => next()));
    return looked;
  }

  /** One pass of the indexer: words first, then looking; one at a time. */
  pass(options: { force?: boolean } = {}): Promise<{ indexed: number; looked: number }> {
    const run = async (): Promise<{ indexed: number; looked: number }> => {
      const indexed = await this.indexWords();
      const looked = await this.lookPass(options);
      await this.weeklyReels().catch(() => undefined);
      return { indexed, looked };
    };
    const chained = (this.passing ?? Promise.resolve()).then(run, run);
    this.passing = chained.catch(() => undefined);
    return chained;
  }

  start(): void {
    if (!this.available) return;
    const again = (): void => {
      if (this.stopped) return;
      this.timer = setTimeout(() => {
        void this.pass()
          .catch((error: unknown) => this.ctx.log.warn({ err: errorMessage(error) }, 'library brain: a pass failed'))
          .finally(again);
      }, this.settings.interval_s * 1000);
      this.timer.unref();
    };
    again();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.abort.abort();
    await this.passing?.catch(() => undefined);
  }

  // ---- reading ---------------------------------------------------------------------------------------------------

  private itemView(row: ItemRow | undefined, jobId: string, tags: string[]): BrainItem {
    return {
      job_id: jobId,
      state: row?.state ?? 'waiting',
      description: row?.description ?? '',
      description_by: row?.description_by ?? null,
      source: row?.source ?? null,
      auto_tags: tags,
      heard: (row?.heard ?? '').slice(0, 400),
      model: row?.model ?? null,
      looked_at: row?.looked_at ?? null,
      error: row?.state === 'failed' ? (row.error ?? null) : null,
    };
  }

  item(jobId: string): BrainItem {
    return this.itemView(this.db.get<ItemRow>('SELECT * FROM brain_items WHERE job_id = ?', jobId), jobId, this.tagsOf(jobId));
  }

  status(principal: Principal): BrainStatus {
    const owner = this.ownerOf(principal);
    const prefs = this.prefs(owner);
    const settings = this.settings;
    const model = this.available ? this.lookModel() : null;
    const base: BrainStatus = {
      enabled: this.available && settings.enabled, mine: prefs.look === 1, weekly_reel: prefs.weekly_reel === 1, total: 0, looked: 0, failed: 0, state: 'off', note: '',
      model: model ? model.label || model.id : null, model_loaded: model ? this.isLoaded(model) : false,
      meaning: Boolean(settings.embeddings && this.ctx.models.get(settings.embeddings)?.embeddings), tags: [],
    };
    if (!base.enabled) return { ...base, note: this.available ? 'Library Brain is turned off on this server.' : 'This server has no full-text search.' };
    const mine = this.mine(principal);
    const counts = this.db.get<{ total: number; looked: number | null; failed: number | null }>(
      `SELECT COUNT(*) AS total, SUM(CASE WHEN b.state = 'looked' THEN 1 ELSE 0 END) AS looked, SUM(CASE WHEN b.state = 'failed' THEN 1 ELSE 0 END) AS failed
       FROM jobs j LEFT JOIN brain_items b ON b.job_id = j.id WHERE ${mine.where}`,
      ...mine.args,
    );
    const tags = this.db.all<{ tag: string; n: number }>(`SELECT t.tag AS tag, COUNT(*) AS n FROM brain_tags t JOIN jobs j ON j.id = t.job_id WHERE ${mine.where} GROUP BY t.tag ORDER BY n DESC, t.tag LIMIT 60`, ...mine.args);
    const total = counts?.total ?? 0;
    const looked = counts?.looked ?? 0;
    const failed = counts?.failed ?? 0;
    const left = total - looked - failed;
    let state: BrainStatus['state'] = 'idle';
    let note = 'Everything has been looked at.';
    if (!prefs.look) {
      state = 'off';
      note = 'You have switched the looking off for your results. Search still reads prompts, names, words and your tags.';
    } else if (!settings.look) {
      state = left > 0 ? 'indexing' : 'idle';
      note = 'This server only indexes words that already exist (generators.library_brain.look is off).';
    } else if (left > 0) {
      const reason = this.blocked(model) ?? this.waitingNote;
      state = reason ? 'waiting' : 'indexing';
      note = reason || 'Looking when the model is idle.';
    }
    return { ...base, total, looked, failed, state, note, tags: tags.map((row) => ({ tag: row.tag, count: row.n })) };
  }

  setPrefsFor(principal: Principal, input: Record<string, unknown>): BrainStatus {
    const patch: Partial<PrefsRow> = {};
    if ('mine' in input) {
      if (typeof input.mine !== 'boolean') throw bad('mine must be true or false', 'mine');
      patch.look = input.mine ? 1 : 0;
    }
    if ('weekly_reel' in input) {
      if (typeof input.weekly_reel !== 'boolean') throw bad('weekly_reel must be true or false', 'weekly_reel');
      patch.weekly_reel = input.weekly_reel ? 1 : 0;
    }
    if (!Object.keys(patch).length) throw bad('Say what to change: mine or weekly_reel');
    this.setPrefs(this.ownerOf(principal), patch);
    return this.status(principal);
  }

  /** `POST /v1/library/brain/forget`: drop every description and tag the indexer wrote for the caller's results. */
  forget(principal: Principal): { forgotten: number } {
    this.requireOn();
    const mine = this.mine(principal);
    const rows = this.db.all<{ id: string }>(`SELECT j.id FROM jobs j JOIN brain_items b ON b.job_id = j.id WHERE ${mine.where} AND (b.state != 'waiting' OR b.description != '')`, ...mine.args);
    this.db.transaction(() => {
      for (const { id } of rows) {
        this.db.run("UPDATE brain_items SET state = 'waiting', description = CASE WHEN description_by = 'you' THEN description ELSE '' END, description_by = CASE WHEN description_by = 'you' THEN 'you' ELSE NULL END, source = NULL, model = NULL, attempts = 0, error = NULL, looked_at = NULL WHERE job_id = ?", id);
        this.db.run('DELETE FROM brain_tags WHERE job_id = ?', id);
        this.db.run('DELETE FROM brain_vectors WHERE job_id = ?', id);
        this.reindex(id);
      }
    });
    return { forgotten: rows.length };
  }

  // ---- search ----------------------------------------------------------------------------------------------------

  private why(queryStems: readonly string[], record: JobRecord, item: ItemRow | undefined, autoTags: readonly string[], userTags: readonly string[]): { why: BrainWhy; best: number } {
    const tagHit = (tags: readonly string[]): string | null => {
      let best: string | null = null;
      let most = 0;
      for (const tag of tags) {
        const stems = foldWords(tag).split(' ').map(stemWord);
        const hits = stems.filter((stem) => queryStems.includes(stem)).length;
        if (hits === stems.length && hits > most) {
          best = tag;
          most = hits;
        }
      }
      return best;
    };
    const auto = tagHit(autoTags);
    const yours = tagHit(userTags);
    const seen = coverage(queryStems, item?.description ?? '');
    const heard = coverage(queryStems, item?.heard ?? '');
    const prompt = coverage(queryStems, promptOf(record));
    const name = coverage(queryStems, str(record.params.meta.name));
    const top = Math.max(seen, heard, prompt, name);
    const heardWords = record.kind === 'music' ? 'lyrics mention it' : record.kind === 'voice' || record.kind === 'avatar' ? 'heard in the speech' : 'in its words';
    // A tag that is the whole query is the clearest reason; else a description that covers the query tells more than one matching tag.
    const whole = (tag: string | null): boolean => tag !== null && foldWords(tag).split(' ').length >= queryStems.length;
    if (whole(yours)) return { why: { kind: 'your_tag', text: `your tag: ${yours}` }, best: 1 };
    if (whole(auto)) return { why: { kind: 'tag', text: `tag: ${auto}` }, best: 1 };
    if (seen > 0 && seen >= top && (seen >= 0.6 || (!auto && !yours))) return { why: { kind: 'seen', text: BRAIN_SOURCE_WORDS[item?.source ?? 'picture'] }, best: seen };
    if (yours) return { why: { kind: 'your_tag', text: `your tag: ${yours}` }, best: 1 };
    if (auto) return { why: { kind: 'tag', text: `tag: ${auto}` }, best: 1 };
    if (heard > 0 && heard >= top) return { why: { kind: 'heard', text: heardWords }, best: heard };
    if (prompt > 0 && prompt >= name) return { why: { kind: 'prompt', text: 'in its prompt' }, best: prompt };
    if (name > 0) return { why: { kind: 'name', text: 'in its name' }, best: name };
    return { why: { kind: 'seen', text: BRAIN_SOURCE_WORDS[item?.source ?? 'prompt'] }, best: top };
  }

  private results(principal: Principal, scored: { id: string; score: number; why: BrainWhy }[], items: Map<string, ItemRow>, tags: Map<string, string[]>): BrainResult[] {
    const records = scored.map((entry) => this.jobs.get(entry.id)).filter((record): record is JobRecord => record !== null);
    const views = new Map(this.library.decorate(principal, records).map((view) => [view.id as string, view]));
    return scored.flatMap((entry) => {
      const job = views.get(entry.id);
      return job ? [{ job: job as BrainResult['job'], item: this.itemView(items.get(entry.id), entry.id, tags.get(entry.id) ?? []), why: entry.why, score: Math.round(entry.score * 1000) / 1000 }] : [];
    });
  }

  /** `GET /v1/library/brain/search?q=`: the caller's Library, by description. */
  async search(principal: Principal, input: { q: string; kinds?: JobKind[]; limit: number }): Promise<BrainSearchResponse> {
    this.requireOn();
    const q = input.q.trim().slice(0, 300);
    const empty: BrainSearchResponse = { q, mode: 'words', total: 0, kinds: {}, results: [] };
    const words = queryWords(q);
    const mine = this.mine(principal);
    if (!words.length || !mine.kinds.length) return empty;
    // New results are searchable at once, by their words.
    await this.indexWords(60).catch(() => 0);
    const stems = [...new Set(words.map(stemWord))];
    const match = words.map((word) => `"${word.replace(/"/g, '')}"*`).join(' OR ');
    const candidates = new Map<string, number>();
    const hits = this.db.all<{ id: string; rank: number }>(
      `SELECT f.job_id AS id, bm25(brain_fts, 3.0, 5.0, 6.0, 2.0) AS rank FROM brain_fts f JOIN jobs j ON j.id = f.job_id WHERE brain_fts MATCH ? AND ${mine.where} ORDER BY rank LIMIT 400`,
      match, ...mine.args,
    );
    hits.forEach((hit, index) => candidates.set(hit.id, 1 - index / Math.max(1, hits.length)));
    // Names and a person's own tags are not in the index (they change without it knowing): matched here.
    const likes = words.map((word) => `%${word.replace(/[\\%_]/g, (char) => `\\${char}`)}%`);
    const byName = this.db.all<{ id: string }>(
      `SELECT j.id FROM jobs j WHERE ${mine.where} AND (${likes.map(() => "LOWER(COALESCE(json_extract(j.params, '$.meta.name'), '')) LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM media_tags t WHERE t.job_id = j.id AND LOWER(t.tag) LIKE ? ESCAPE '\\')").join(' OR ')}) LIMIT 200`,
      ...mine.args, ...likes.flatMap((like) => [like, like]),
    );
    for (const row of byName) if (!candidates.has(row.id)) candidates.set(row.id, 0);
    // Meaning: results whose description is close to the query, whatever words they use.
    let mode: BrainSearchResponse['mode'] = 'words';
    const meaning = new Map<string, number>();
    try {
      const vector = await this.embed(principal, q, undefined);
      if (vector) {
        const rows = this.db.all<{ id: string; vec: Uint8Array }>(`SELECT v.job_id AS id, v.vec AS vec FROM brain_vectors v JOIN jobs j ON j.id = v.job_id WHERE v.model = ? AND ${mine.where}`, vector.model, ...mine.args);
        for (const row of rows) meaning.set(row.id, cosine(vector.vector, blobVector(row.vec)));
        if (rows.length) mode = 'meaning';
      }
    } catch (error) {
      this.ctx.log.debug({ err: errorMessage(error) }, 'library brain: search by words only (the embeddings model did not answer)');
    }
    const close = [...meaning.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40).filter(([, value]) => value >= 0.45);
    for (const [id] of close) if (!candidates.has(id)) candidates.set(id, 0);

    const ids = [...candidates.keys()];
    const items = this.itemsOfMany(ids);
    const autoTags = this.tagsOfMany(ids);
    const userTags = new Map<string, string[]>();
    for (let start = 0; start < ids.length; start += 400) {
      const chunk = ids.slice(start, start + 400);
      for (const row of this.db.all<{ job_id: string; tag: string }>(`SELECT job_id, tag FROM media_tags WHERE job_id IN (${placeholders(chunk.length)})`, ...chunk)) userTags.set(row.job_id, [...(userTags.get(row.job_id) ?? []), row.tag]);
    }
    // One or two words: all of them. Three: two. A longer description: at least half of its words.
    const need = stems.length <= 2 ? 1 : stems.length === 3 ? 0.66 : 0.5;
    const scored: { id: string; kind: JobKind; score: number; why: BrainWhy }[] = [];
    for (const id of ids) {
      const record = this.jobs.get(id);
      if (!record || (input.kinds?.length && !input.kinds.includes(record.kind))) continue;
      const item = items.get(id);
      const auto = autoTags.get(id) ?? [];
      const yours = userTags.get(id) ?? [];
      const all = coverage(stems, [str(record.params.meta.name), promptOf(record), item?.description ?? '', auto.join(' '), yours.join(' '), item?.heard ?? ''].join(' '));
      const cos = meaning.get(id) ?? 0;
      const near = Math.max(0, (cos - 0.3) / 0.7);
      if (all < need && cos < 0.45) continue;
      const { why } = this.why(stems, record, item, auto, yours);
      const tagCover = coverage(stems, `${auto.join(' ')} ${yours.join(' ')}`);
      const seenCover = coverage(stems, item?.description ?? '');
      const lexical = all * (0.55 + 0.45 * all) + 0.15 * tagCover + 0.1 * seenCover + 0.1 * (candidates.get(id) ?? 0);
      const score = mode === 'meaning' ? 0.6 * lexical + 0.6 * near : lexical;
      scored.push({ id, kind: record.kind, score, why: all < need ? { kind: 'meaning', text: 'close in meaning' } : why });
    }
    scored.sort((a, b) => b.score - a.score || (a.id < b.id ? 1 : -1));
    const kinds: Record<string, number> = {};
    for (const entry of scored) kinds[entry.kind] = (kinds[entry.kind] ?? 0) + 1;
    const page = scored.slice(0, input.limit);
    return { q, mode, total: scored.length, kinds, results: this.results(principal, page, items, autoTags) };
  }

  /** `GET /v1/library/brain/items/{id}/similar`: more like this one, from the caller's Library. */
  similar(principal: Principal, id: string, limit: number): { id: string; mode: 'words' | 'meaning'; results: BrainResult[] } {
    this.requireOn();
    const record = this.own(principal, id);
    const mine = this.mine(principal);
    const item = this.db.get<ItemRow>('SELECT * FROM brain_items WHERE job_id = ?', record.id);
    const tags = [...this.tagsOf(record.id), ...this.db.all<{ tag: string }>('SELECT tag FROM media_tags WHERE job_id = ?', record.id).map((row) => row.tag)];
    const text = [item?.description ?? '', promptOf(record), str(record.params.meta.name)].join(' ');
    const candidates = new Set<string>();
    const words = [...new Set([...tags.flatMap((tag) => foldWords(tag).split(' ')), ...queryWords(text, 16)])].filter((word) => word.length >= 3).slice(0, 24);
    if (words.length) {
      const match = words.map((word) => `"${word.replace(/"/g, '')}"*`).join(' OR ');
      for (const row of this.db.all<{ id: string }>(`SELECT f.job_id AS id FROM brain_fts f JOIN jobs j ON j.id = f.job_id WHERE brain_fts MATCH ? AND ${mine.where} ORDER BY bm25(brain_fts, 3.0, 5.0, 6.0, 2.0) LIMIT 300`, match, ...mine.args)) candidates.add(row.id);
    }
    // Pictures that look alike, whatever was written about them.
    if (item?.phash) for (const row of this.db.all<{ id: string }>(`SELECT b.job_id AS id FROM brain_items b JOIN jobs j ON j.id = b.job_id WHERE b.phash IS NOT NULL AND ${mine.where} ORDER BY j.created_at DESC LIMIT 2000`, ...mine.args)) candidates.add(row.id);
    const own = this.db.get<{ model: string; vec: Uint8Array }>('SELECT model, vec FROM brain_vectors WHERE job_id = ?', record.id);
    const vectors = new Map<string, Float32Array>();
    if (own) for (const row of this.db.all<{ id: string; vec: Uint8Array }>(`SELECT v.job_id AS id, v.vec AS vec FROM brain_vectors v JOIN jobs j ON j.id = v.job_id WHERE v.model = ? AND ${mine.where}`, own.model, ...mine.args)) {
      vectors.set(row.id, blobVector(row.vec));
      candidates.add(row.id);
    }
    candidates.delete(record.id);
    const ids = [...candidates];
    const items = this.itemsOfMany(ids);
    const autoTags = this.tagsOfMany(ids);
    const mineVector = own ? blobVector(own.vec) : null;
    const self = { tags, description: text, phash: item?.phash ?? null };
    const scored: { id: string; score: number; why: BrainWhy }[] = [];
    for (const other of ids) {
      const row = items.get(other);
      const otherTags = autoTags.get(other) ?? [];
      const otherRecord = this.jobs.get(other);
      if (!otherRecord) continue;
      const words2 = likeness(self, { tags: otherTags, description: `${row?.description ?? ''} ${promptOf(otherRecord)}`, phash: row?.phash ?? null });
      const cos = mineVector && vectors.has(other) ? Math.max(0, (cosine(mineVector, vectors.get(other) as Float32Array) - 0.3) / 0.7) : 0;
      const score = mineVector ? 0.5 * words2 + 0.5 * cos : words2;
      if (score < 0.12) continue;
      const shared = otherTags.find((tag) => tags.some((mineTag) => foldWords(mineTag).split(' ').map(stemWord).join(' ') === foldWords(tag).split(' ').map(stemWord).join(' ')));
      scored.push({ id: other, score, why: shared ? { kind: 'tag', text: `tag: ${shared}` } : cos > words2 ? { kind: 'meaning', text: 'close in meaning' } : { kind: 'seen', text: 'looks or reads alike' } });
    }
    scored.sort((a, b) => b.score - a.score);
    return { id: record.id, mode: mineVector ? 'meaning' : 'words', results: this.results(principal, scored.slice(0, limit), items, autoTags) };
  }

  // ---- a person's edits ------------------------------------------------------------------------------------------

  getItem(principal: Principal, id: string): BrainItem {
    this.requireOn();
    return this.item(this.own(principal, id).id);
  }

  /** Write (or clear) the description by hand. An edited description is never overwritten by the indexer. */
  describe(principal: Principal, id: string, description: unknown): BrainItem {
    this.requireOn();
    const record = this.own(principal, id);
    if (typeof description !== 'string' || description.length > 1000) throw bad('description must be text of at most 1000 characters', 'description');
    const text = description.replace(/\s+/g, ' ').trim();
    this.db.transaction(() => {
      this.db.run('INSERT OR IGNORE INTO brain_items (job_id, kind, state, heard, created_at) VALUES (?,?,?,?,?)', record.id, record.kind, 'waiting', heardOf(record), record.createdAt);
      // Cleared: "you" stays the author, so the indexer does not write the same sentence back.
      this.db.run("UPDATE brain_items SET description = ?, description_by = 'you' WHERE job_id = ?", text, record.id);
      this.reindex(record.id, promptOf(record));
    });
    this.db.run('DELETE FROM brain_vectors WHERE job_id = ?', record.id);
    return this.item(record.id);
  }

  /** Remove a tag the indexer added; it is not added to this result again. */
  removeTag(principal: Principal, id: string, tag: string): BrainItem {
    this.requireOn();
    const record = this.own(principal, id);
    const clean = cleanAutoTag(tag) ?? tag.trim().toLowerCase();
    this.db.transaction(() => {
      this.db.run('DELETE FROM brain_tags WHERE job_id = ? AND tag = ?', record.id, clean);
      this.db.run('INSERT OR IGNORE INTO brain_removed_tags (job_id, tag) VALUES (?,?)', record.id, clean);
      this.reindex(record.id);
    });
    return this.item(record.id);
  }

  /** Make a tag the indexer added one of the person's own tags (it then behaves like any tag of theirs). */
  keepTag(principal: Principal, id: string, tag: string): BrainItem {
    this.requireOn();
    const record = this.own(principal, id);
    const clean = cleanAutoTag(tag) ?? '';
    if (!this.db.get('SELECT 1 AS x FROM brain_tags WHERE job_id = ? AND tag = ?', record.id, clean)) throw new ApiError(404, 'not_found', 'This result has no such suggested tag');
    const own = cleanTag(clean);
    if (!own) throw bad('That tag cannot be kept', 'tag');
    this.db.transaction(() => {
      this.db.run('INSERT OR IGNORE INTO media_tags (job_id, tag) VALUES (?, ?)', record.id, own);
      this.db.run('DELETE FROM brain_tags WHERE job_id = ? AND tag = ?', record.id, clean);
      this.db.run('INSERT OR IGNORE INTO brain_removed_tags (job_id, tag) VALUES (?,?)', record.id, clean);
      this.reindex(record.id);
    });
    return this.item(record.id);
  }

  /** `POST …/items/{id}/look`: look at this one now (again), whether or not the model is loaded. */
  async lookNow(principal: Principal, id: string): Promise<BrainItem> {
    this.requireOn();
    const record = this.own(principal, id);
    if (!this.prefs(this.ownerOf(principal)).look) throw new ApiError(409, 'conflict', 'You have switched the looking off for your results. Switch it on first.');
    await this.indexWords(60);
    if (!this.db.get('SELECT 1 AS x FROM brain_items WHERE job_id = ?', record.id)) throw new ApiError(409, 'conflict', 'This result cannot be indexed (it is hidden or not finished)');
    try {
      return await this.lookAt(record, principal);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(502, 'upstream_error', `It could not be looked at: ${errorMessage(error)}`);
    }
  }

  // ---- suggestions -------------------------------------------------------------------------------------------------

  suggestions(principal: Principal): BrainSuggestions {
    this.requireOn();
    const owner = this.ownerOf(principal);
    const mine = this.mine(principal);
    const dismissed = new Set(this.db.all<{ key: string }>('SELECT key FROM brain_dismissed WHERE owner = ?', owner).map((row) => row.key));
    const existing = new Set(this.db.all<{ name: string }>('SELECT name FROM media_collections WHERE owner = ?', principalActor(principal)).map((row) => row.name.toLowerCase()));
    const collections: BrainCollectionSuggestion[] = [];
    const tagRows = this.db.all<{ tag: string; n: number }>(
      `SELECT t.tag AS tag, COUNT(*) AS n FROM brain_tags t JOIN jobs j ON j.id = t.job_id WHERE ${mine.where} GROUP BY t.tag HAVING n >= ? ORDER BY n DESC, t.tag LIMIT 60`,
      ...mine.args, this.settings.collection_min,
    );
    const total = this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM jobs j WHERE ${mine.where}`, ...mine.args)?.n ?? 0;
    for (const row of tagRows) {
      if (collections.length >= 6) break;
      const key = `col:${row.tag}`;
      const name = collectionNameFor(row.tag);
      // A tag on most of the Library ("digital art") sorts nothing.
      if (dismissed.has(key) || existing.has(name.toLowerCase()) || existing.has(row.tag) || (total >= 20 && row.n > total * 0.6)) continue;
      const sample = this.db.all<{ id: string }>(`SELECT j.id FROM brain_tags t JOIN jobs j ON j.id = t.job_id WHERE t.tag = ? AND ${mine.where} ORDER BY j.created_at DESC LIMIT 4`, row.tag, ...mine.args).map((r) => r.id);
      collections.push({ key, tag: row.tag, name, count: row.n, sample });
    }
    const hashed = this.db.all<{ id: string; phash: string; created_at: number }>(
      `SELECT b.job_id AS id, b.phash AS phash, j.created_at AS created_at FROM brain_items b JOIN jobs j ON j.id = b.job_id WHERE b.phash IS NOT NULL AND ${mine.where} ORDER BY j.created_at DESC LIMIT 2000`,
      ...mine.args,
    );
    const age = new Map(hashed.map((row) => [row.id, row.created_at]));
    const duplicates: BrainDuplicateGroup[] = [];
    let duplicateCount = 0;
    for (const group of duplicateGroups(hashed)) {
      const ids = [...group].sort((a, b) => (age.get(a) ?? 0) - (age.get(b) ?? 0) || (a < b ? -1 : 1));
      const key = `dup:${createHash('sha1').update(ids.join(',')).digest('hex').slice(0, 16)}`;
      if (dismissed.has(key)) continue;
      duplicateCount += ids.length - 1;
      if (duplicates.length >= 20) continue;
      const records = ids.map((id) => this.jobs.get(id)).filter((record): record is JobRecord => record !== null);
      duplicates.push({ key, ids, jobs: this.library.decorate(principal, records) });
    }
    return { collections, duplicates, duplicate_count: duplicateCount, reel: this.reelOf(principal) };
  }

  /** Turn a suggested collection into a real one, with every result that carries the tag. */
  acceptCollection(principal: Principal, input: Record<string, unknown>): Record<string, unknown> {
    this.requireOn();
    const tag = cleanAutoTag(input.tag);
    if (!tag) throw bad('tag is required: the tag the collection is made from', 'tag');
    const mine = this.mine(principal);
    const ids = this.db.all<{ id: string }>(`SELECT j.id FROM brain_tags t JOIN jobs j ON j.id = t.job_id WHERE t.tag = ? AND ${mine.where} ORDER BY j.created_at DESC LIMIT 500`, tag, ...mine.args).map((row) => row.id);
    if (!ids.length) throw new ApiError(404, 'not_found', 'None of your results carries that tag');
    const name = typeof input.name === 'string' && input.name.trim() ? input.name : collectionNameFor(tag);
    const collection = this.library.createCollection(principal, { name, ids, icon: 'sparkles' });
    this.db.run('INSERT OR IGNORE INTO brain_dismissed (owner, key) VALUES (?,?)', this.ownerOf(principal), `col:${tag}`);
    return collection;
  }

  dismiss(principal: Principal, input: Record<string, unknown>): { dismissed: string } {
    this.requireOn();
    const key = typeof input.key === 'string' ? input.key : '';
    if (!/^(col|dup):[\p{L}\p{N}\- ]{1,60}$/u.test(key)) throw bad('key must be the key of a suggestion', 'key');
    this.db.run('INSERT OR IGNORE INTO brain_dismissed (owner, key) VALUES (?,?)', this.ownerOf(principal), key);
    return { dismissed: key };
  }

  // ---- the reel ------------------------------------------------------------------------------------------------

  private reelFile(owner: string): string {
    return join(this.ctx.paths.state, 'brain', 'reels', `${createHash('sha256').update(owner).digest('hex').slice(0, 24)}.mp4`);
  }

  /** Starred results a reel can be cut from: this week's first, older ones to fill it. */
  private reelParts(principal: Principal): { parts: ReelPart[]; song: string | null } {
    const mine = this.mine(principal);
    const max = this.settings.reel.max_items;
    const rows = this.db.all<{ id: string }>(
      `SELECT j.id FROM jobs j WHERE ${mine.where} AND json_extract(j.params, '$.meta.favorite') = 1 AND j.kind IN ('image','cutout','video','3d','avatar','music')
       ORDER BY (j.created_at >= ?) DESC, j.created_at DESC LIMIT 80`,
      ...mine.args, nowS() - WEEK_S,
    );
    const parts: ReelPart[] = [];
    let song: string | null = null;
    for (const { id } of rows) {
      const record = this.jobs.get(id);
      if (!record) continue;
      if (record.kind === 'music') {
        song ??= audioFile(this.jobs, record);
        continue;
      }
      if (parts.length >= max) continue;
      const video = videoFile(this.jobs, record);
      const file = video ?? stillFile(this.jobs, record);
      if (file && existsSync(file)) parts.push({ file, video: Boolean(video) });
    }
    return { parts, song };
  }

  reelOf(principal: Principal): BrainReel {
    const owner = this.ownerOf(principal);
    const prefs = this.prefs(owner);
    const ready = prefs.reel_state === 'ready' && existsSync(this.reelFile(owner));
    const available = this.settings.reel.enabled ? this.reelParts(principal).parts.length : 0;
    return {
      state: this.reels.has(owner) ? 'making' : ready ? 'ready' : prefs.reel_state === 'failed' ? 'failed' : 'none',
      made_at: ready ? prefs.reel_at : null, items: ready ? prefs.reel_items : 0, seconds: ready ? prefs.reel_seconds : null, available, error: prefs.reel_state === 'failed' ? prefs.reel_error : null,
    };
  }

  /** `POST /v1/library/brain/reel`: cut the caller's starred results into a short video (CPU only). Answers at once. */
  startReel(principal: Principal): BrainReel {
    this.requireOn();
    if (!this.settings.reel.enabled) throw new ApiError(503, 'model_unavailable', 'The weekly reel is turned off on this server (generators.library_brain.reel.enabled)');
    const owner = this.ownerOf(principal);
    if (this.reels.has(owner)) return this.reelOf(principal);
    const { parts, song } = this.reelParts(principal);
    if (parts.length < 2) throw new ApiError(409, 'conflict', 'A reel is cut from your starred pictures and videos: star at least two first');
    this.reels.add(owner);
    const target = this.reelFile(owner);
    const work = join(this.ctx.paths.state, 'brain', 'reels', `work-${randomId(8)}`);
    mkdirSync(join(this.ctx.paths.state, 'brain', 'reels'), { recursive: true, mode: 0o700 });
    void makeReel(parts, song, this.settings.reel.seconds, `${target}.tmp.mp4`, work)
      .then((made) => {
        if (made.ok) {
          rmSync(target, { force: true });
          renameSync(`${target}.tmp.mp4`, target);
          this.setPrefs(owner, { reel_state: 'ready', reel_at: nowS(), reel_items: parts.length, reel_seconds: made.seconds, reel_error: null });
        } else {
          this.setPrefs(owner, { reel_state: 'failed', reel_error: made.error });
        }
      })
      .catch((error: unknown) => this.setPrefs(owner, { reel_state: 'failed', reel_error: errorMessage(error).slice(0, 200) }))
      .finally(() => {
        this.reels.delete(owner);
        rmSync(work, { recursive: true, force: true });
      });
    return this.reelOf(principal);
  }

  reelVideo(rc: RouteContext, principal: Principal): void {
    const owner = this.ownerOf(principal);
    const file = this.reelFile(owner);
    if (this.prefs(owner).reel_state !== 'ready' || !existsSync(file) || statSync(file).size === 0) throw new ApiError(404, 'not_found', 'No reel yet');
    sendFile(rc, file, { mime: 'video/mp4', filename: 'moonpie-reel.mp4', inline: true, cacheControl: 'private, no-store' });
  }

  /** Accounts that asked for a weekly reel and whose last one is a week old get a new one. */
  private async weeklyReels(): Promise<void> {
    if (!this.settings.reel.enabled) return;
    const due = this.db.all<PrefsRow>('SELECT * FROM brain_prefs WHERE weekly_reel = 1 AND (reel_at IS NULL OR reel_at < ?)', nowS() - WEEK_S);
    for (const row of due) {
      const [type, id] = row.owner.split(':');
      const user = type === 'user' && id ? this.ctx.users.get(id) : null;
      if (!user || user.disabled || this.reels.has(row.owner)) continue;
      try {
        this.startReel({ kind: 'session', user, sessionHash: '', csrf: '', expiresAt: 0 });
      } catch {
        // Nothing starred this week: try again next pass after a day.
        this.setPrefs(row.owner, { reel_at: nowS() - WEEK_S + 86400 });
      }
    }
  }
}

export function brainRoutes(brain: LibraryBrain): RouteDef[] {
  const who = (rc: RouteContext): Principal => rc.principal as Principal;
  const body = (rc: RouteContext): Record<string, unknown> => (isRecord(rc.req.body) ? rc.req.body : {});
  const param = (rc: RouteContext, name: string): string => (rc.req.params as Record<string, string | undefined>)[name] ?? '';
  const query = (rc: RouteContext, name: string): string | undefined => {
    const value = (rc.req.query as Record<string, string | string[] | undefined>)[name];
    return Array.isArray(value) ? value[0] : value;
  };
  const limit = (rc: RouteContext, fallback: number, max: number): number => Math.max(1, Math.min(max, Math.trunc(Number(query(rc, 'limit') ?? fallback)) || fallback));
  // Incognito: nothing of an incognito session is indexed, and a search of the Library is not part of one.
  const plain = (rc: RouteContext): void => {
    if (rc.incognito) throw new ApiError(409, 'conflict', 'Library Brain reads your Library, which an incognito session has no part in. Leave incognito to use it.');
  };
  const route = (method: RouteDef['method'], path: string, handler: RouteDef['handler'], extra: Partial<RouteDef> = {}): RouteDef => ({
    method, path, profiles: API_PROFILES, auth: { anyScope: ['images', '3d', 'sound', 'video', 'avatar', 'voice'] }, dialect: 'moonpie',
    handler: (rc) => {
      plain(rc);
      return handler(rc);
    },
    ...extra,
  });
  return [
    route('GET', BRAIN_ROUTES.status, (rc) => brain.status(who(rc))),
    route('PATCH', BRAIN_ROUTES.prefs, (rc) => brain.setPrefsFor(who(rc), body(rc))),
    route('GET', BRAIN_ROUTES.search, (rc) => {
      const kinds = (query(rc, 'kind') ?? '').split(',').filter(Boolean) as JobKind[];
      return brain.search(who(rc), { q: query(rc, 'q') ?? '', ...(kinds.length ? { kinds } : {}), limit: limit(rc, 40, 100) });
    }),
    route('GET', BRAIN_ROUTES.item, (rc) => brain.getItem(who(rc), param(rc, 'id'))),
    route('GET', BRAIN_ROUTES.similar, (rc) => brain.similar(who(rc), param(rc, 'id'), limit(rc, 12, 48))),
    route('POST', BRAIN_ROUTES.look, (rc) => brain.lookNow(who(rc), param(rc, 'id')), { generation: true }),
    route('PUT', BRAIN_ROUTES.description, (rc) => brain.describe(who(rc), param(rc, 'id'), body(rc).description)),
    route('DELETE', BRAIN_ROUTES.description, (rc) => brain.describe(who(rc), param(rc, 'id'), '')),
    route('DELETE', BRAIN_ROUTES.tag, (rc) => brain.removeTag(who(rc), param(rc, 'id'), param(rc, 'tag'))),
    route('POST', BRAIN_ROUTES.keepTag, (rc) => brain.keepTag(who(rc), param(rc, 'id'), param(rc, 'tag'))),
    route('GET', BRAIN_ROUTES.suggestions, (rc) => brain.suggestions(who(rc))),
    route('POST', BRAIN_ROUTES.acceptCollection, (rc) => {
      void rc.reply.code(201);
      return brain.acceptCollection(who(rc), body(rc));
    }),
    route('POST', BRAIN_ROUTES.dismiss, (rc) => brain.dismiss(who(rc), body(rc))),
    route('POST', BRAIN_ROUTES.forget, (rc) => brain.forget(who(rc))),
    route('GET', BRAIN_ROUTES.reel, (rc) => brain.reelOf(who(rc))),
    route('POST', BRAIN_ROUTES.reel, (rc) => {
      void rc.reply.code(202);
      return brain.startReel(who(rc));
    }),
    route('GET', BRAIN_ROUTES.reelVideo, (rc) => brain.reelVideo(rc, who(rc))),
  ];
}
