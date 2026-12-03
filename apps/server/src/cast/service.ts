import { readFileSync } from 'node:fs';
import {
  CAST_LIMITS, CAST_SLOTS, CAST_SLOT_LABELS, EMOTION_PRESETS, castPicturePrompt, cleanTraits, plainCastDraft,
  type CastCharacter, type CastDraft, type CastPictureView, type CastSlot, type CastVoice, type CastVoiceView,
} from '@moonpie/shared';
import { isAdmin, principalActor, principalAllows, type Principal } from '../auth/principal.js';
import type { Api } from '../generators/api.js';
import type { JobRecord } from '../generators/jobs.js';
import { KOKORO_FALLBACK, OPENAI_VOICES } from '../generators/kinds.js';
import type { ResolvedVoice } from '../generators/voices.js';
import { ApiError } from '../http/errors.js';
import { randomId } from '../util/crypto.js';
import { errorMessage, isRecord, nowS } from '../util/misc.js';
import type { CastConfig } from './config.js';
import { callerFor, jsonObjectIn, ownerOf, ownership, principalOf, textField, unprocessable, type Owned } from './owner.js';

/**
 * Cast (docs/CAST.md): characters. One table of thin records that point at finished picture jobs and at a voice of
 * the voice library. Pictures are ordinary image jobs (`meta.cast = {character, slot}`): the portrait first, then the
 * other views with the portrait as the reference, so the character looks the same in each.
 */

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS cast_characters (
    id TEXT PRIMARY KEY,
    key_id TEXT,
    user_id TEXT,
    name TEXT NOT NULL,
    shared INTEGER NOT NULL DEFAULT 0,
    data TEXT NOT NULL,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
  );
  CREATE INDEX IF NOT EXISTS cast_characters_user ON cast_characters(user_id);
  CREATE INDEX IF NOT EXISTS cast_characters_key ON cast_characters(key_id);
`;

interface CastData {
  description: string;
  bio: string;
  traits: string[];
  look: string;
  style: string;
  line: string;
  voice: CastVoice | null;
  /** Slot -> the finished image job shown for it. */
  pictures: Partial<Record<CastSlot, string>>;
  /** Slot -> the image job being drawn for it. */
  pending: Partial<Record<CastSlot, string>>;
  /** Slot -> why its last drawing failed. */
  failed: Partial<Record<CastSlot, string>>;
  /** Draw the other views when the portrait is done. */
  auto_views: boolean;
  real_person: boolean;
  consent: { given: boolean; at: number; by: string | null } | null;
}

export interface CastRow extends Owned {
  id: string;
  name: string;
  shared: boolean;
  data: CastData;
  createdAt: number;
  updatedAt: number;
}

interface DbRow {
  [column: string]: unknown;
  id: string;
  key_id: string | null;
  user_id: string | null;
  name: string;
  shared: number;
  data: string;
  created_at: number;
  updated_at: number;
}

const ID = /^cast_[a-z0-9]{12}$/;
const BUILTIN = new Set<string>([...KOKORO_FALLBACK, ...Object.keys(OPENAI_VOICES)]);

const DRAFT_SYSTEM =
  'You design characters for a creative studio. From one sentence about a character you write a short character sheet. ' +
  'Reply with exactly one JSON object and nothing else, with these fields: "name" (the character\'s name, at most 5 words), ' +
  '"bio" (2 or 3 sentences: who they are and how they talk), "traits" (3 to 5 short phrases), "look" (one detailed sentence ' +
  'describing only what a picture of them shows: body, face, clothes, colours, materials; no names, no story), "style" (a ' +
  'short picture style such as "gouache storybook illustration" or "3D animated film still"), "line" (one sentence they ' +
  'would say, in their own voice, under 25 words), "voice" (the id of the best fitting voice from the list given) and ' +
  '"mood" (one of: neutral, warm, calm, excited, serious). Keep to what the sentence says; invent details only where needed.';

const DRAFT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'bio', 'traits', 'look', 'style', 'line', 'voice', 'mood'],
  properties: {
    name: { type: 'string' }, bio: { type: 'string' }, traits: { type: 'array', items: { type: 'string' } }, look: { type: 'string' },
    style: { type: 'string' }, line: { type: 'string' }, voice: { type: 'string' }, mood: { type: 'string' },
  },
};

export class CastService {
  constructor(private readonly api: Api, private readonly config: () => CastConfig) {
    api.ctx.db.exec(SCHEMA);
  }

  private get db() {
    return this.api.ctx.db;
  }

  private get jobs() {
    return this.api.jobs;
  }

  // ---- rows -----------------------------------------------------------------------------------------------------

  private parse(row: DbRow): CastRow {
    let data: Partial<CastData> = {};
    try {
      const parsed: unknown = JSON.parse(row.data);
      if (isRecord(parsed)) data = parsed as Partial<CastData>;
    } catch {
      data = {};
    }
    return {
      id: row.id, keyId: row.key_id, userId: row.user_id, name: row.name, shared: row.shared === 1, createdAt: row.created_at, updatedAt: row.updated_at,
      data: {
        description: data.description ?? '', bio: data.bio ?? '', traits: data.traits ?? [], look: data.look ?? '', style: data.style ?? '', line: data.line ?? '',
        voice: data.voice ?? null, pictures: data.pictures ?? {}, pending: data.pending ?? {}, failed: data.failed ?? {}, auto_views: data.auto_views === true,
        real_person: data.real_person === true, consent: data.consent ?? null,
      },
    };
  }

  private save(row: CastRow): void {
    row.updatedAt = nowS();
    this.db.run('UPDATE cast_characters SET name = ?, shared = ?, data = ?, updated_at = ? WHERE id = ?', row.name, row.shared ? 1 : 0, JSON.stringify(row.data), row.updatedAt, row.id);
  }

  raw(id: string): CastRow | null {
    if (!ID.test(id)) return null;
    const row = this.db.get<DbRow>('SELECT * FROM cast_characters WHERE id = ?', id);
    return row ? this.parse(row) : null;
  }

  /** `you`, `other` (an admin), `shared` (everyone may use it), or null: not for this caller. */
  private access(principal: Principal, row: CastRow): 'you' | 'other' | 'shared' | null {
    const own = ownership(this.api, principal, row);
    if (own === 'you') return 'you';
    if (row.shared) return 'shared';
    return own;
  }

  /** A character the caller may use, or a 404 that does not say whether somebody else's has this id. */
  get(principal: Principal, id: string): CastRow {
    const row = this.raw(id);
    if (!row || !this.access(principal, row)) throw new ApiError(404, 'not_found', 'Unknown character');
    return row;
  }

  /** A character the caller may change: their own (admins: anyone's). */
  private mine(principal: Principal, id: string): CastRow {
    const row = this.get(principal, id);
    const access = this.access(principal, row);
    if (access !== 'you' && !(access === 'other' || isAdmin(principal))) throw new ApiError(403, 'forbidden', 'This character is shared with you: duplicate it to change it');
    return row;
  }

  list(principal: Principal): CastRow[] {
    const rows = this.db.all<DbRow>('SELECT * FROM cast_characters ORDER BY updated_at DESC LIMIT 2000').map((row) => this.parse(row));
    return rows.filter((row) => this.access(principal, row) !== null);
  }

  limit(): number {
    return this.config().max_per_owner;
  }

  private countOwn(principal: Principal): number {
    const owner = ownerOf(principal);
    const row = owner.keyId
      ? this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cast_characters WHERE key_id = ?', owner.keyId)
      : this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cast_characters WHERE user_id = ?', owner.userId);
    return row?.n ?? 0;
  }

  // ---- views ----------------------------------------------------------------------------------------------------

  /** The finished picture of a slot: its job and file, or null (never drawn, or the job was deleted). */
  private picture(row: CastRow, slot: CastSlot): { job: JobRecord; file: string } | null {
    const id = row.data.pictures[slot];
    const job = id ? this.jobs.get(id) : null;
    const file = job && job.state === 'succeeded' ? this.jobs.file(job, 'image.png') : null;
    return job && file ? { job, file } : null;
  }

  /** The files of a character's pictures, portrait first: the references that keep it looking the same. */
  referenceFiles(row: CastRow, max = 4): string[] {
    const order: CastSlot[] = ['portrait', 'full', 'side', 'back'];
    return order.flatMap((slot) => this.picture(row, slot)?.file ?? []).slice(0, max);
  }

  pictureFile(row: CastRow, slot: CastSlot): string | null {
    return this.picture(row, slot)?.file ?? null;
  }

  private voiceView(principal: Principal, voice: CastVoice | null): CastVoiceView | null {
    if (!voice) return null;
    let resolved: ResolvedVoice | null = null;
    let reason: string | null = null;
    if (BUILTIN.has(voice.voice) || /^[a-z]{2}_[a-z0-9_]+$/.test(voice.voice)) {
      resolved = { type: 'builtin', id: voice.voice, name: null };
    } else {
      try {
        resolved = this.api.voices?.resolve(principal, voice.voice) ?? null;
        if (!resolved) reason = 'This voice is not in the voice library';
      } catch (error) {
        reason = error instanceof ApiError && error.status !== 404 ? error.message : 'This voice belongs to somebody else: pick one of your own';
      }
    }
    return { ...voice, name: resolved?.name ?? (resolved ? voice.voice : null), type: resolved?.type ?? null, usable: resolved !== null, reason };
  }

  view(principal: Principal, row: CastRow): CastCharacter {
    const access = this.access(principal, row) ?? 'other';
    const pictures: CastPictureView[] = CAST_SLOTS.map((slot) => {
      const ready = this.picture(row, slot);
      const pending = row.data.pending[slot];
      const drawing = pending ? this.jobs.isActive(pending) : false;
      const seen = ready && (access !== 'shared' || this.jobs.visible(principal, ready.job));
      return {
        slot,
        job_id: seen && ready ? ready.job.id : null,
        state: drawing ? 'drawing' : ready ? 'ready' : row.data.failed[slot] ? 'failed' : 'empty',
        url: ready ? `/v1/cast/${row.id}/pictures/${slot}?v=${ready.job.id.slice(-6)}` : null,
        error: !drawing && !ready ? (row.data.failed[slot] ?? null) : null,
      };
    });
    return {
      id: row.id, object: 'cast.character', name: row.name, description: row.data.description, bio: row.data.bio, traits: row.data.traits, look: row.data.look,
      style: row.data.style, line: row.data.line, voice: this.voiceView(principal, row.data.voice), pictures, real_person: row.data.real_person, consent: row.data.consent,
      shared: row.shared, owner: access, created_at: row.createdAt, updated_at: row.updatedAt,
    };
  }

  // ---- fields ---------------------------------------------------------------------------------------------------

  private voiceField(principal: Principal, raw: unknown): CastVoice | null {
    if (raw === null || raw === undefined) return null;
    if (!isRecord(raw) || typeof raw.voice !== 'string' || !raw.voice.trim()) throw unprocessable('voice must be an object with a voice id (see GET /v1/audio/voices)', 'voice');
    const id = raw.voice.trim();
    if (id.length > 64) throw unprocessable('voice.voice is not a voice id', 'voice');
    // A library voice must be one the caller may speak with (resolve answers 404 for anybody else's).
    if (!BUILTIN.has(id)) {
      const resolved = this.api.voices?.resolve(principal, id) ?? null;
      if (!resolved && !/^[a-z]{2}_[a-z0-9_]+$/.test(id)) throw unprocessable(`Unknown voice ${id}`, 'voice');
    }
    const out: CastVoice = { voice: id };
    if (typeof raw.engine === 'string' && raw.engine && raw.engine !== 'auto') {
      if (!/^[a-z_]{2,24}$/.test(raw.engine)) throw unprocessable('voice.engine is not a speech engine', 'voice');
      out.engine = raw.engine;
    }
    if (typeof raw.preset === 'string' && raw.preset) {
      if (!EMOTION_PRESETS.some((preset) => preset.id === raw.preset)) throw unprocessable(`voice.preset must be one of ${EMOTION_PRESETS.map((preset) => preset.id).join(', ')}`, 'voice');
      out.preset = raw.preset;
    }
    if (raw.speed !== undefined && raw.speed !== null) {
      if (typeof raw.speed !== 'number' || !(raw.speed >= 0.5 && raw.speed <= 2)) throw unprocessable('voice.speed must be a number from 0.5 to 2', 'voice');
      out.speed = raw.speed;
    }
    return out;
  }

  private isClone(principal: Principal, voice: CastVoice | null): boolean {
    if (!voice || BUILTIN.has(voice.voice)) return false;
    try {
      return this.api.voices?.resolve(principal, voice.voice)?.type === 'clone';
    } catch {
      return false;
    }
  }

  /** Apply the request's fields to `data`; returns the new name. The real-person rule is checked on the result. */
  private apply(principal: Principal, row: { name: string; shared: boolean; data: CastData }, input: Record<string, unknown>, creating: boolean): void {
    if (creating || input.name !== undefined) {
      const name = textField(input, 'name', CAST_LIMITS.name).replace(/\s+/g, ' ');
      if (!name) throw unprocessable('Give the character a name', 'name');
      row.name = name;
    }
    const data = row.data;
    for (const field of ['description', 'bio', 'look', 'style', 'line'] as const) {
      if (input[field] !== undefined) data[field] = textField(input, field, CAST_LIMITS[field]);
    }
    if (input.traits !== undefined) {
      if (input.traits !== null && !Array.isArray(input.traits)) throw unprocessable('traits must be a list of short phrases', 'traits');
      data.traits = cleanTraits(input.traits);
    }
    if (input.voice !== undefined) data.voice = this.voiceField(principal, input.voice);
    if (input.real_person !== undefined) {
      if (typeof input.real_person !== 'boolean') throw unprocessable('real_person must be true or false', 'real_person');
      data.real_person = input.real_person;
    }
    if (input.shared !== undefined) {
      if (typeof input.shared !== 'boolean') throw unprocessable('shared must be true or false', 'shared');
      row.shared = input.shared;
    }
    // A real person's likeness, or a cloned voice: the same "I have the right to use this" tick voice clones need.
    const needsConsent = data.real_person || this.isClone(principal, data.voice);
    if (input.consent === true) data.consent = { given: true, at: nowS(), by: principalActor(principal) };
    else if (input.consent === false) data.consent = null;
    if (needsConsent && data.consent?.given !== true) {
      throw unprocessable('This character is a real person or speaks with a cloned voice: confirm that you have the right to use the likeness (consent: true)', 'consent');
    }
    if (!needsConsent && input.consent === undefined) data.consent = data.consent?.given ? data.consent : null;
  }

  // ---- create, change, delete -----------------------------------------------------------------------------------

  create(principal: Principal, input: Record<string, unknown>): CastRow {
    const limit = this.config().max_per_owner;
    if (limit > 0 && this.countOwn(principal) >= limit) throw new ApiError(409, 'conflict', `You have ${limit} characters, the most one account may keep: delete one first`);
    const draft = { name: '', shared: false, data: { description: '', bio: '', traits: [], look: '', style: '', line: '', voice: null, pictures: {}, pending: {}, failed: {}, auto_views: false, real_person: false, consent: null } as CastData };
    this.apply(principal, draft, input, true);
    const draw = input.draw === undefined || input.draw === null ? false : input.draw;
    if (draw !== false && draw !== 'sheet' && draw !== 'portrait') throw unprocessable('draw must be "sheet", "portrait" or false', 'draw');
    const owner = ownerOf(principal);
    const now = nowS();
    const row: CastRow = { id: `cast_${randomId(12).toLowerCase().replace(/[^a-z0-9]/g, 'x')}`, ...owner, name: draft.name, shared: draft.shared, data: draft.data, createdAt: now, updatedAt: now };
    this.db.run('INSERT INTO cast_characters (id, key_id, user_id, name, shared, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', row.id, row.keyId, row.userId, row.name, row.shared ? 1 : 0, JSON.stringify(row.data), now, now);
    if (draw) {
      try {
        this.draw(principal, row, ['portrait'], draw === 'sheet');
      } catch (error) {
        // The character is kept; its sheet says why nothing is being drawn.
        row.data.failed.portrait = errorMessage(error);
        this.save(row);
      }
    }
    return row;
  }

  update(principal: Principal, id: string, input: Record<string, unknown>): CastRow {
    const row = this.mine(principal, id);
    this.apply(principal, row, input, false);
    if (input.pictures !== undefined) {
      if (!isRecord(input.pictures)) throw unprocessable('pictures must be an object of slot: image id', 'pictures');
      for (const [slot, value] of Object.entries(input.pictures)) {
        if (!(CAST_SLOTS as readonly string[]).includes(slot)) throw unprocessable(`pictures.${slot}: the slots are ${CAST_SLOTS.join(', ')}`, 'pictures');
        if (value === null) {
          delete row.data.pictures[slot as CastSlot];
          continue;
        }
        const job = typeof value === 'string' ? this.jobs.get(value) : null;
        if (!job || !this.jobs.visible(principal, job) || (job.kind !== 'image' && job.kind !== 'cutout') || job.state !== 'succeeded' || !this.jobs.file(job, 'image.png')) {
          throw new ApiError(404, 'not_found', `Unknown image ${String(value)}: use a finished image of your library`);
        }
        row.data.pictures[slot as CastSlot] = job.id;
        delete row.data.failed[slot as CastSlot];
      }
    }
    this.save(row);
    return row;
  }

  remove(principal: Principal, id: string): void {
    const row = this.mine(principal, id);
    for (const job of Object.values(row.data.pending)) if (job && this.jobs.isActive(job)) void this.jobs.cancel(job).catch(() => undefined);
    this.db.run('DELETE FROM cast_characters WHERE id = ?', row.id);
  }

  /** A copy the caller owns (of their own character, or of one shared with them). Pictures are kept by reference. */
  duplicate(principal: Principal, id: string): CastRow {
    const source = this.get(principal, id);
    const limit = this.config().max_per_owner;
    if (limit > 0 && this.countOwn(principal) >= limit) throw new ApiError(409, 'conflict', `You have ${limit} characters, the most one account may keep: delete one first`);
    const voice = this.voiceView(principal, source.data.voice);
    const now = nowS();
    const data: CastData = {
      ...structuredClone(source.data), pending: {}, failed: {}, auto_views: false,
      // Only pictures whose job the caller may see come along: the copy must not open somebody else's library.
      pictures: Object.fromEntries(CAST_SLOTS.flatMap((slot) => {
        const picture = this.picture(source, slot);
        return picture && this.jobs.visible(principal, picture.job) ? [[slot, picture.job.id]] : [];
      })),
      voice: voice?.usable ? source.data.voice : null,
    };
    if (this.isClone(principal, data.voice) || data.real_person) data.consent = data.consent?.given ? { given: true, at: now, by: principalActor(principal) } : null;
    const row: CastRow = { id: `cast_${randomId(12).toLowerCase().replace(/[^a-z0-9]/g, 'x')}`, ...ownerOf(principal), name: `${source.name} copy`.slice(0, CAST_LIMITS.name), shared: false, data, createdAt: now, updatedAt: now };
    this.db.run('INSERT INTO cast_characters (id, key_id, user_id, name, shared, data, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?, ?)', row.id, row.keyId, row.userId, row.name, JSON.stringify(row.data), now, now);
    return row;
  }

  // ---- pictures -------------------------------------------------------------------------------------------------

  /**
   * Draw pictures of the sheet: ordinary image jobs. The portrait is drawn from the words alone; every other view
   * takes the portrait as its reference. `thenViews`: once the portrait is done, draw the views that are missing.
   */
  draw(principal: Principal, row: CastRow, slots: CastSlot[], thenViews = false): JobRecord[] {
    if (!row.data.look && !row.data.description) throw unprocessable('Describe how the character looks first (look)', 'look');
    const portrait = this.picture(row, 'portrait');
    const made: JobRecord[] = [];
    for (const slot of slots) {
      const earlier = row.data.pending[slot];
      if (earlier && this.jobs.isActive(earlier)) continue;
      if (slot !== 'portrait' && !portrait) throw new ApiError(409, 'conflict', 'Draw the portrait first: the other views are drawn from it');
      const body: Record<string, unknown> = {
        prompt: castPicturePrompt({ name: row.name, look: row.data.look, description: row.data.description, style: row.data.style }, slot),
        width: slot === 'portrait' || slot === 'side' ? 1024 : 768,
        height: slot === 'portrait' || slot === 'side' ? 1024 : 1344,
        seed: null,
        steps: 4,
        name: `${row.name} · ${CAST_SLOT_LABELS[slot].toLowerCase()}`.slice(0, 80),
      };
      // The reference is passed by path, not by id, so drawing a view never depends on who may see the portrait job.
      const jobs = slot === 'portrait' || !portrait ? this.api.gen.images(callerFor(this.api, principal), body) : this.imagesWithReference(principal, body, portrait.file);
      const job = jobs[0] as JobRecord;
      this.jobs.patchMeta(job, { cast: { character: row.id, slot } });
      row.data.pending[slot] = job.id;
      delete row.data.failed[slot];
      made.push(job);
    }
    if (slots.includes('portrait')) row.data.auto_views = thenViews;
    this.save(row);
    return made;
  }

  /** An image job with a file of this server as its one reference picture. */
  private imagesWithReference(principal: Principal, body: Record<string, unknown>, file: string): JobRecord[] {
    return this.api.gen.images(callerFor(this.api, principal), { ...body, reference_images_base64: [this.dataOf(file)] });
  }

  private dataOf(file: string): string {
    return this.readFile(file).toString('base64');
  }

  /** Replaced by tests that have no real files. */
  readFile: (file: string) => Buffer = (file) => readFileSync(file);

  /** A picture job of a character finished: show it (or keep why it failed), then draw the views that wait for it. */
  onPicture(job: JobRecord): void {
    const meta = job.params.meta.cast;
    if (!isRecord(meta) || typeof meta.character !== 'string' || typeof meta.slot !== 'string') return;
    const row = this.raw(meta.character);
    const slot = meta.slot as CastSlot;
    if (!row || row.data.pending[slot] !== job.id) return;
    delete row.data.pending[slot];
    if (job.state === 'succeeded') {
      row.data.pictures[slot] = job.id;
      delete row.data.failed[slot];
    } else if (job.state === 'failed') {
      row.data.failed[slot] = job.error?.message ?? 'The picture could not be drawn';
    }
    const chain = slot === 'portrait' && job.state === 'succeeded' && row.data.auto_views;
    if (slot === 'portrait') row.data.auto_views = false;
    this.save(row);
    if (!chain) return;
    const principal = principalOf(this.api.ctx, row);
    if (!principal) return;
    try {
      this.draw(principal, row, CAST_SLOTS.filter((other) => other !== 'portrait' && !row.data.pictures[other]));
    } catch (error) {
      for (const other of CAST_SLOTS) if (other !== 'portrait' && !row.data.pictures[other] && !row.data.pending[other]) row.data.failed[other] = errorMessage(error);
      this.save(row);
    }
  }

  /** After a restart: pictures that finished (or vanished) while the server was down. */
  recover(): void {
    const rows = this.db.all<DbRow>("SELECT * FROM cast_characters WHERE data LIKE '%\"pending\":{\"%'").map((row) => this.parse(row));
    for (const row of rows) {
      for (const [slot, id] of Object.entries(row.data.pending) as [CastSlot, string][]) {
        const job = this.jobs.get(id);
        if (!job) {
          delete row.data.pending[slot];
          this.save(row);
        } else if (!this.jobs.isActive(id)) this.onPicture(job);
      }
    }
  }

  // ---- voice ----------------------------------------------------------------------------------------------------

  /** The speech request fields of a character's voice, for the caller: null when it has none they can speak with. */
  speechFields(principal: Principal, row: CastRow): { body: Record<string, unknown>; voice: ResolvedVoice | null } | null {
    const view = this.voiceView(principal, row.data.voice);
    if (!view || !view.usable) return null;
    const body: Record<string, unknown> = { voice: view.voice };
    if (view.engine) body.engine = view.engine;
    if (view.preset) body.preset = view.preset;
    if (typeof view.speed === 'number') body.speed = view.speed;
    let voice: ResolvedVoice | null = null;
    if (view.type !== 'builtin') voice = this.api.voices?.resolve(principal, view.voice) ?? null;
    return { body, voice };
  }

  /** `POST /v1/cast/{id}/audition`: the character says a line (a speech job of the Voice studio). */
  audition(principal: Principal, id: string, input: Record<string, unknown>): JobRecord {
    if (!principalAllows(principal, 'voice')) throw new ApiError(403, 'scope_denied', 'An audition speaks with the voice model: this needs the voice scope as well');
    const row = this.get(principal, id);
    const fields = this.speechFields(principal, row);
    if (!fields) throw new ApiError(409, 'conflict', row.data.voice ? 'This character\'s voice belongs to somebody else: pick one of your own' : 'This character has no voice yet');
    const text = textField(input, 'text', CAST_LIMITS.line) || row.data.line || `Hello. My name is ${row.name}.`;
    const config = this.api.config();
    return this.api.gen.speech(callerFor(this.api, principal), { ...fields.body, input: text, response_format: 'mp3', name: `${row.name}: audition`.slice(0, 80) }, config.voice_model, this.api.voiceCompanion(), fields.voice, { engineModels: config.voice_engines, splitHelpers: 0, meta: { cast: { character: row.id, audition: true } } });
  }

  // ---- draft ----------------------------------------------------------------------------------------------------

  /** The voices a draft may pick from: the built-in ones (with their gender) and the caller's library. */
  private voiceChoices(principal: Principal): { id: string; about: string }[] {
    const accents: Record<string, string> = { a: 'American', b: 'British' };
    const builtin = KOKORO_FALLBACK.filter((id) => id[0] === 'a' || id[0] === 'b').slice(0, 24).map((id) => ({ id, about: `${accents[id[0] as string] ?? ''} ${id[1] === 'f' ? 'female' : 'male'}`.trim() }));
    const library = (this.api.voices?.list(principal) ?? []).filter((voice) => voice.owner !== 'other').slice(0, 20).map((voice) => ({ id: voice.id, about: `${voice.type === 'clone' ? 'cloned voice' : 'blend'} "${voice.name}"${voice.description ? `: ${voice.description.slice(0, 80)}` : ''}` }));
    return [...library, ...builtin];
  }

  /**
   * `POST /v1/cast/draft`: a character sheet from one sentence. The language model writes it when the caller may use
   * one (the `llm` scope) and one answers; otherwise the sentence itself becomes the sheet (`source: "plain"`).
   */
  async draft(principal: Principal, input: Record<string, unknown>, signal?: AbortSignal): Promise<CastDraft> {
    const description = textField(input, 'description', CAST_LIMITS.description);
    if (description.length < 3) throw unprocessable('Describe the character in a sentence', 'description');
    const style = textField(input, 'style', CAST_LIMITS.style);
    const plain = plainCastDraft(description, style);
    if (!principalAllows(principal, 'llm')) return { ...plain, note: 'Written without the language model (your account has no llm scope): fill in the sheet by hand.' };
    const choices = this.voiceChoices(principal);
    try {
      const admission = this.api.ctx.llm.admit(principal, this.config().llm_model ?? undefined, 'interactive');
      const abort = AbortSignal.any([AbortSignal.timeout(120_000), ...(signal ? [signal] : [])]);
      const result = await this.api.ctx.llm.runJson({
        admission,
        requestId: `req_cast${randomId(16)}`,
        route: '/v1/cast/draft',
        kind: 'chat',
        body: {
          model: admission.model.id,
          messages: [
            { role: 'system', content: DRAFT_SYSTEM },
            { role: 'user', content: `The character: ${description}\n${style ? `Picture style asked for: ${style}\n` : ''}\nVoices to choose from:\n${choices.map((voice) => `- ${voice.id}: ${voice.about}`).join('\n')}` },
          ],
          max_tokens: 900,
          temperature: 0.8,
          chat_template_kwargs: { enable_thinking: false },
          response_format: { type: 'json_schema', json_schema: { name: 'character', strict: true, schema: DRAFT_SCHEMA } },
        },
        clientIp: null,
        incognito: false,
        signal: abort,
      });
      const reply = (result.body as { choices?: { message?: { content?: unknown } }[] } | null)?.choices?.[0]?.message?.content;
      const parsed = jsonObjectIn(typeof reply === 'string' ? reply : '');
      if (!parsed) return { ...plain, note: 'The language model did not answer with a character sheet: fill it in by hand, or try again.' };
      const text = (field: string, max: number, fallback: string): string => (typeof parsed[field] === 'string' && (parsed[field] as string).trim() ? (parsed[field] as string).replace(/\s+/g, ' ').trim().slice(0, max) : fallback);
      const voiceId = typeof parsed.voice === 'string' && choices.some((voice) => voice.id === parsed.voice) ? (parsed.voice as string) : (plain.voice?.voice ?? 'af_heart');
      const mood = typeof parsed.mood === 'string' && EMOTION_PRESETS.some((preset) => preset.id === parsed.mood) && parsed.mood !== 'neutral' ? (parsed.mood as string) : null;
      return {
        name: text('name', CAST_LIMITS.name, plain.name), bio: text('bio', CAST_LIMITS.bio, plain.bio), traits: cleanTraits(parsed.traits), look: text('look', CAST_LIMITS.look, plain.look),
        style: style || text('style', CAST_LIMITS.style, ''), line: text('line', CAST_LIMITS.line, ''), voice: { voice: voiceId, ...(mood ? { preset: mood } : {}) }, source: 'model', note: null,
      };
    } catch (error) {
      if (signal?.aborted) throw error;
      this.api.ctx.log.debug({ error: errorMessage(error) }, 'cast draft: the language model did not answer');
      return { ...plain, note: `The language model is not available (${errorMessage(error).slice(0, 120)}): fill in the sheet by hand, or try again.` };
    }
  }
}
