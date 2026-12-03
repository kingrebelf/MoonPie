import { createReadStream, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import type { Readable } from 'node:stream';
import {
  PROP_FORMATS, PROP_MATERIALS, PROP_PACK_ID_RE, PROP_PRESETS, PROP_SHOP_LIMITS, PROP_SHOP_ROUTES, PropBuildSettingsSchema, PropInputSchema, PropItemUpdateSchema,
  PropPackCreateSchema, PropPackUpdateSchema, PropRerollSchema, PropRestyleSchema, multiviewPrompt, nextNightStart, parsePropPlan, propConceptPrompt, propCountIn,
  propLicenceText, propPlannerMessages, propReferencePrompt, propSlug,
  type MultiviewAngleId, type PropBuildSettings, type PropFile, type PropFormat, type PropItem, type PropPack, type PropPackState, type PropShopConfig, type PropShopInfo,
} from '@moonpie/shared';
import { zipStream, type ZipStreamEntry } from '../agents/zip.js';
import { isAdmin, principalActor, principalAllows, type Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import type { Api } from '../generators/api.js';
import type { GeneratorsExtension } from '../generators/index.js';
import type { JobRecord } from '../generators/jobs.js';
import type { Caller } from '../generators/kinds.js';
import { ApiError, notFound, toApiError } from '../http/errors.js';
import { randomId } from '../util/crypto.js';
import { nowS } from '../util/misc.js';
import type { PackRow, PackStore, StoredItem } from './store.js';

const ACTIVE: readonly PropPackState[] = ['planning', 'concepts', 'waiting', 'building'];
const VIEW_ANGLES: readonly MultiviewAngleId[] = ['side', 'back'];
const TEXTURE: Record<PropBuildSettings['material'], string> = { colour: 'baked', pbr: 'pbr', vertex: 'vertex' };

class Aborted extends Error {}

export interface PropShopOptions {
  ctx: AppContext;
  store: PackStore;
  generators: GeneratorsExtension;
  /** Test hooks. Never derived from request data. */
  test?: { now?: () => Date; retryMs?: number };
}

/**
 * Prop Shop (docs/PROP-SHOP.md): packs of game-ready props.
 *
 * A pack is a row (`prop_packs`) and one driver, an async loop that looks at the pack's state and does the next step:
 * plan (one language-model call), draw (the style reference, then a concept per prop), wait for the night, build
 * (cut-out, optional extra views, 3D, workbench exports, one prop after another). Every step is an ordinary generator
 * job of the pack's owner, submitted through the same code as the HTTP routes, so scopes, quotas, queue limits and
 * accounting apply unchanged; building asks for the `batch` class. Job ids are saved before they are waited for, so a
 * restart picks a pack up where it was: `start()` drives every unfinished pack again.
 */
export class PropShop {
  private readonly drivers = new Map<string, { abort: AbortController; again: boolean }>();
  /** Packs holding a build slot (`max_packs_building`). */
  private readonly building = new Set<string>();
  private stopped = false;

  constructor(private readonly options: PropShopOptions) {}

  private get ctx(): AppContext {
    return this.options.ctx;
  }

  private get store(): PackStore {
    return this.options.store;
  }

  config(): PropShopConfig {
    const api = this.options.generators.api;
    if (api) return api.config().prop_shop;
    throw new ApiError(503, 'model_unavailable', 'The generators are not running on this server');
  }

  private api(): Api {
    const api = this.options.generators.api;
    if (!api) throw new ApiError(503, 'model_unavailable', 'The generators are not running on this server');
    return api;
  }

  private today(): Date {
    return this.options.test?.now?.() ?? new Date();
  }

  dir(id: string): string {
    return join(this.ctx.paths.outputs, 'prop-packs', id);
  }

  // ---- lifecycle ------------------------------------------------------------------------------------------

  start(): void {
    this.stopped = false;
    const unfinished = this.store.unfinished();
    for (const pack of unfinished) this.kick(pack.id);
    if (unfinished.length) this.ctx.log.info({ packs: unfinished.length }, 'prop shop: picked up packs from the previous run');
  }

  stop(): void {
    this.stopped = true;
    for (const driver of this.drivers.values()) driver.abort.abort();
  }

  // ---- reading --------------------------------------------------------------------------------------------

  info(principal: Principal): PropShopInfo {
    const config = this.config();
    const api = this.api();
    const problems: string[] = [];
    const missing = (['image', 'cutout', '3d', '3d-post'] as const).filter((model) => !api.pool.hasGenerator(model));
    if (missing.length) problems.push(`Not installed on this server: ${missing.map((model) => ({ image: 'the image model', cutout: 'background removal', '3d': 'the 3D model (TRELLIS.2)', '3d-post': 'the 3D workbench (Blender)' })[model]).join(', ')}.`);
    if (!principalAllows(principal, 'images')) problems.push('Your account or key may not make pictures (the images scope).');
    if (!config.enabled) problems.push('Prop Shop is switched off on this server (Settings → Generators).');
    const planner = principalAllows(principal, 'llm') && (this.ctx.models.resolve(config.planner_model ?? undefined) ?? this.ctx.models.defaultModel()) !== null;
    return {
      enabled: config.enabled,
      max_props: config.max_props,
      presets: PROP_PRESETS,
      formats: PROP_FORMATS.filter((format) => format !== 'fbx' || api.pool.hasGenerator('3d-post')),
      materials: PROP_MATERIALS,
      night_start: config.night_start,
      night_end: config.night_end,
      problems,
      planner,
    };
  }

  /** The caller's pack, or a 404 that does not say whether somebody else's has this id. Admins reach every pack. */
  require(principal: Principal, id: string): PackRow {
    const row = PROP_PACK_ID_RE.test(id) ? this.store.get(id) : null;
    if (!row || (row.owner !== principalActor(principal) && !isAdmin(principal))) throw notFound('Unknown pack');
    return row;
  }

  list(principal: Principal, all: boolean): { packs: PropPack[] } {
    return { packs: this.store.list(all && isAdmin(principal) ? null : principalActor(principal)).map((row) => this.toApi(row)) };
  }

  toApi(row: PackRow): PropPack {
    const items: PropItem[] = row.items.map((item, n) => ({
      n,
      name: item.name,
      description: item.description,
      height_m: item.height_m,
      approved: item.approved,
      concept: { ...item.concept },
      build: { state: item.build.state, message: item.build.message, error: item.build.error, cutout_job: item.build.cutout_job, model_job: item.build.model_job, files: item.build.files, faces: item.build.faces },
    }));
    return {
      id: row.id,
      object: 'prop_pack',
      title: row.title,
      prompt: row.prompt,
      state: row.state,
      message: row.message,
      error: row.error,
      style: { sentence: row.style.sentence, palette: row.style.palette, reference_job: row.style.reference_job, reference_state: row.style.reference_state },
      settings: row.settings,
      items,
      counts: {
        total: items.length,
        drawn: items.filter((item) => item.concept.state === 'ready').length,
        approved: items.filter((item) => item.approved && item.concept.state === 'ready').length,
        built: items.filter((item) => item.build.state === 'built').length,
        failed: items.filter((item) => item.build.state === 'failed').length,
      },
      collection_id: row.collection_id,
      created_at: row.created_at,
      updated_at: row.updated_at,
      starts_at: row.starts_at,
      build_started_at: row.build_started_at,
      finished_at: row.finished_at,
      bytes: items.reduce((sum, item) => sum + item.build.files.reduce((s, file) => s + file.bytes, 0), 0),
      owner: row.owner,
    };
  }

  // ---- changing a pack (the owner's requests) -------------------------------------------------------------

  /** Load, change, save. The driver and the routes both go through here, so neither overwrites the other. */
  private mutate(id: string, change: (row: PackRow) => void): PackRow | null {
    const row = this.store.get(id);
    if (!row) return null;
    change(row);
    row.updated_at = nowS();
    this.store.save(row);
    return row;
  }

  private newItem(input: { name: string; description?: string; height_m?: number }): StoredItem {
    return {
      key: randomId(10),
      name: input.name,
      description: input.description ?? '',
      height_m: input.height_m ?? 1,
      approved: true,
      concept: { state: 'pending', job_id: null, attempt: 0, error: null },
      build: { state: 'none', message: null, error: null, cutout_job: null, model_job: null, views: [], files: [], faces: null },
    };
  }

  private requireUsable(principal: Principal): void {
    if (!this.config().enabled) throw new ApiError(409, 'conflict', 'Prop Shop is switched off on this server');
    if (!principalAllows(principal, 'images')) throw new ApiError(403, 'forbidden', 'Prop Shop paints concept pictures: this needs the images scope as well as 3d');
  }

  create(principal: Principal, input: unknown): PropPack {
    this.requireUsable(principal);
    const body = PropPackCreateSchema.parse(input ?? {});
    const config = this.config();
    const owner = principalActor(principal);
    if (this.store.count(owner) >= config.max_packs_per_owner) throw new ApiError(409, 'conflict', `You have ${config.max_packs_per_owner} packs, the most one account may keep here. Delete one first.`);
    if (body.props && body.props.length > config.max_props) throw new ApiError(422, 'invalid_request', `A pack holds at most ${config.max_props} props on this server`);
    if (!body.props && !principalAllows(principal, 'llm')) throw new ApiError(403, 'forbidden', 'Writing the prop list uses the language model: this needs the llm scope. Or send your own list in props.');
    const count = Math.min(config.max_props, body.count ?? propCountIn(body.prompt) ?? 8);
    const now = nowS();
    const given = (body.props ?? []).map((prop) => ({ name: prop.name, description: prop.description ?? '', height_m: prop.height_m ?? 1 }));
    const row: PackRow = {
      id: `ppk_${randomId(16)}`,
      owner,
      key_id: principal.kind === 'key' ? principal.key.id : null,
      user_id: principal.kind === 'session' ? principal.user.id : null,
      title: body.prompt.replace(/\s+/g, ' ').slice(0, 60),
      prompt: body.prompt,
      state: given.length ? 'concepts' : 'planning',
      message: given.length ? 'Painting the style reference' : 'Writing the prop list',
      error: null,
      style: { sentence: body.style ?? (given.length ? body.prompt.replace(/\s+/g, ' ').slice(0, PROP_SHOP_LIMITS.styleMax) : ''), palette: [], reference_job: null, reference_state: 'pending', seed: Math.floor(Math.random() * 2_000_000_000), given: body.style ?? '', count, given_props: given },
      settings: null,
      items: given.map((prop) => this.newItem(prop)),
      collection_id: null,
      starts_at: null,
      build_started_at: null,
      finished_at: null,
      created_at: now,
      updated_at: now,
    };
    this.store.insert(row);
    this.kick(row.id);
    return this.toApi(row);
  }

  update(row: PackRow, input: unknown): PropPack {
    const body = PropPackUpdateSchema.parse(input ?? {});
    const next = this.mutate(row.id, (pack) => {
      if (body.title) pack.title = body.title;
    });
    return this.toApi(next ?? row);
  }

  private editable(row: PackRow): void {
    if (row.state !== 'review' && row.state !== 'concepts') throw new ApiError(409, 'conflict', row.state === 'planning' ? 'The prop list is still being written' : 'This pack is being built or is finished; its concepts cannot be changed any more');
  }

  private itemAt(row: PackRow, n: string | number): StoredItem {
    const item = /^\d{1,3}$/.test(String(n)) ? row.items[Number(n)] : undefined;
    if (!item) throw notFound('Unknown prop');
    return item;
  }

  updateItem(row: PackRow, n: string, input: unknown): PropPack {
    const body = PropItemUpdateSchema.parse(input ?? {});
    const key = this.itemAt(row, n).key;
    const rename = body.name !== undefined || body.description !== undefined;
    if (rename) this.editable(row);
    else if (ACTIVE.includes(row.state) && row.state !== 'concepts') throw new ApiError(409, 'conflict', 'This pack is being built; wait for it or cancel the build');
    const next = this.mutate(row.id, (pack) => {
      const item = pack.items.find((entry) => entry.key === key);
      if (!item) return;
      if (body.approved !== undefined) item.approved = body.approved;
      if (body.name !== undefined) item.name = body.name;
      if (body.description !== undefined) item.description = body.description;
      if (body.height_m !== undefined) item.height_m = body.height_m;
    });
    return this.toApi(next ?? row);
  }

  addItem(principal: Principal, row: PackRow, input: unknown): PropPack {
    this.requireUsable(principal);
    this.editable(row);
    const body = PropInputSchema.parse(input ?? {});
    if (row.items.length >= this.config().max_props) throw new ApiError(422, 'invalid_request', `A pack holds at most ${this.config().max_props} props on this server`);
    const next = this.mutate(row.id, (pack) => {
      pack.items.push(this.newItem(body));
      pack.state = 'concepts';
      pack.message = 'Painting concepts';
    });
    this.kick(row.id);
    return this.toApi(next ?? row);
  }

  removeItem(row: PackRow, n: string): PropPack {
    this.editable(row);
    const item = this.itemAt(row, n);
    if (item.concept.state === 'drawing' && item.concept.job_id) void this.cancelJob(item.concept.job_id);
    const next = this.mutate(row.id, (pack) => {
      pack.items = pack.items.filter((entry) => entry.key !== item.key);
    });
    return this.toApi(next ?? row);
  }

  /** Paint one concept again: a new seed, and a new description when one is sent. */
  reroll(principal: Principal, row: PackRow, n: string, input: unknown): PropPack {
    this.requireUsable(principal);
    this.editable(row);
    const body = PropRerollSchema.parse(input ?? {});
    const item = this.itemAt(row, n);
    if (item.concept.attempt >= PROP_SHOP_LIMITS.rerollsMax) throw new ApiError(429, 'rate_limited', 'This prop was painted too many times; change its description or remove it');
    if (item.concept.state === 'drawing' && item.concept.job_id) void this.cancelJob(item.concept.job_id);
    const next = this.mutate(row.id, (pack) => {
      const entry = pack.items.find((candidate) => candidate.key === item.key);
      if (!entry) return;
      if (body.description !== undefined) entry.description = body.description;
      entry.concept = { state: 'pending', job_id: null, attempt: entry.concept.attempt + 1, error: null };
      pack.state = 'concepts';
      pack.message = 'Painting concepts';
    });
    this.kick(row.id);
    return this.toApi(next ?? row);
  }

  /** A new style sentence: the reference picture and every concept are painted again. */
  restyle(principal: Principal, row: PackRow, input: unknown): PropPack {
    this.requireUsable(principal);
    this.editable(row);
    const body = PropRestyleSchema.parse(input ?? {});
    for (const item of row.items) if (item.concept.state === 'drawing' && item.concept.job_id) void this.cancelJob(item.concept.job_id);
    if (row.style.reference_state === 'drawing' && row.style.reference_job) void this.cancelJob(row.style.reference_job);
    const next = this.mutate(row.id, (pack) => {
      pack.style = { ...pack.style, sentence: body.style, given: body.style, reference_job: null, reference_state: 'pending', seed: Math.floor(Math.random() * 2_000_000_000) };
      for (const item of pack.items) item.concept = { state: 'pending', job_id: null, attempt: item.concept.attempt + 1, error: null };
      pack.state = 'concepts';
      pack.message = 'Painting the style reference';
    });
    this.kick(row.id);
    return this.toApi(next ?? row);
  }

  /** Start (or start again) the build of the approved props. */
  build(principal: Principal, row: PackRow, input: unknown): PropPack {
    this.requireUsable(principal);
    if (!principalAllows(principal, '3d')) throw new ApiError(403, 'forbidden', 'Building a pack needs the 3d scope');
    if (ACTIVE.includes(row.state)) throw new ApiError(409, 'conflict', row.state === 'building' || row.state === 'waiting' ? 'This pack is being built already' : 'The concepts are still being painted');
    const settings = PropBuildSettingsSchema.parse(input ?? {});
    const formats = [...new Set<PropFormat>(['glb', ...settings.formats])];
    const todo = row.items.filter((item) => item.approved && item.concept.state === 'ready' && item.build.state !== 'built');
    if (todo.length === 0) throw new ApiError(422, 'invalid_request', row.items.some((item) => item.approved && item.build.state === 'built') ? 'Every approved prop is built already' : 'Approve at least one finished concept first');
    const startsAt = settings.start === 'night' ? nextNightStart(this.today(), this.config().night_start, this.config().night_end).getTime() / 1000 : null;
    const waits = startsAt !== null && startsAt > this.today().getTime() / 1000 + 1;
    const next = this.mutate(row.id, (pack) => {
      pack.settings = { ...settings, formats };
      for (const item of pack.items) {
        if (!todo.some((entry) => entry.key === item.key)) continue;
        // A prop that failed starts over from its concept; one that was only waiting keeps the jobs it already has.
        if (item.build.state === 'failed') item.build = { state: 'waiting', message: null, error: null, cutout_job: null, model_job: null, views: [], files: [], faces: null };
        else item.build = { ...item.build, state: 'waiting', message: null, error: null };
      }
      pack.state = waits ? 'waiting' : 'building';
      pack.starts_at = waits ? startsAt : null;
      pack.message = waits ? `Waiting for the night (${this.config().night_start})` : 'Waiting for a turn in the batch queue';
      pack.error = null;
      pack.finished_at = null;
    });
    this.kick(row.id);
    return this.toApi(next ?? row);
  }

  /** Build one prop again after it failed (with the pack's settings). */
  rebuild(principal: Principal, row: PackRow, n: string): PropPack {
    const item = this.itemAt(row, n);
    if (!row.settings) throw new ApiError(409, 'conflict', 'This pack was never built; press Build pack first');
    if (item.build.state !== 'failed') throw new ApiError(409, 'conflict', 'Only a prop that failed can be built again');
    this.mutate(row.id, (pack) => {
      const entry = pack.items.find((candidate) => candidate.key === item.key);
      if (entry) entry.approved = true;
    });
    return this.build(principal, this.store.get(row.id) ?? row, { ...row.settings, start: 'now' });
  }

  /** Stop what the pack is doing. Painted concepts and built props are kept. */
  async cancel(row: PackRow): Promise<PropPack> {
    if (!ACTIVE.includes(row.state)) return this.toApi(row);
    const wasBuild = row.state === 'building' || row.state === 'waiting';
    const next = this.mutate(row.id, (pack) => {
      pack.state = wasBuild ? (pack.items.some((item) => item.build.state === 'built') ? 'done' : 'review') : pack.items.length ? 'review' : 'cancelled';
      pack.message = wasBuild ? 'The build was stopped' : 'Stopped';
      pack.starts_at = null;
      for (const item of pack.items) {
        if (item.concept.state === 'drawing' || item.concept.state === 'pending') item.concept = { ...item.concept, state: 'failed', error: 'Stopped' };
        if (!['none', 'built', 'failed'].includes(item.build.state)) item.build = { ...item.build, state: 'none', message: null };
      }
      if (pack.style.reference_state === 'drawing' || pack.style.reference_state === 'pending') pack.style.reference_state = pack.style.reference_job ? 'failed' : 'pending';
    });
    this.drivers.get(row.id)?.abort.abort();
    const jobs = [row.style.reference_job, ...row.items.flatMap((item) => [item.concept.job_id, item.build.cutout_job, item.build.model_job, ...item.build.views.flatMap((view) => [view.image_job, view.cutout_job])])];
    await Promise.all(jobs.filter((id): id is string => id !== null).map((id) => this.cancelJob(id)));
    return this.toApi(next ?? row);
  }

  async remove(row: PackRow): Promise<void> {
    await this.cancel(row);
    this.store.remove(row.id);
    rmSync(this.dir(row.id), { recursive: true, force: true });
  }

  private async cancelJob(id: string): Promise<void> {
    const jobs = this.api().jobs;
    if (!jobs.isActive(id)) return;
    await jobs.cancel(id).catch(() => undefined);
  }

  // ---- files ----------------------------------------------------------------------------------------------

  /** The built GLB of one prop, for the preview. */
  modelFile(row: PackRow, n: string): { path: string; name: string } {
    const item = this.itemAt(row, n);
    const file = item.build.files.find((entry) => entry.format === 'glb');
    const path = file ? join(this.dir(row.id), file.name) : null;
    if (!path || !existsSync(path)) throw new ApiError(404, 'not_found', 'This prop has no model yet');
    return { path, name: file?.name.split('/').pop() ?? 'prop.glb' };
  }

  /** The image job whose thumbnail stands for a prop (`n`) or for the pack's style (`n` null). */
  pictureJob(row: PackRow, n: string | null): string {
    if (n === null) {
      if (!row.style.reference_job || row.style.reference_state !== 'ready') throw new ApiError(404, 'not_found', 'No style picture yet');
      return row.style.reference_job;
    }
    const item = this.itemAt(row, n);
    const jobs = this.api().jobs;
    const cutout = item.build.cutout_job ? jobs.get(item.build.cutout_job) : null;
    const id = cutout?.state === 'succeeded' ? cutout.id : item.concept.state === 'ready' ? item.concept.job_id : null;
    if (!id) throw new ApiError(404, 'not_found', 'This prop has no picture yet');
    return id;
  }

  /** `pack.json`: what is in the zip, for import scripts. */
  manifest(row: PackRow): Record<string, unknown> {
    const built = row.items.filter((item) => item.build.state === 'built');
    return {
      title: row.title,
      prompt: row.prompt,
      style: row.style.sentence,
      palette: row.style.palette,
      made_with: 'Moon-Pie Prop Shop',
      made_at: new Date((row.finished_at ?? nowS()) * 1000).toISOString(),
      units: 'metres',
      up_axis: 'Y',
      pivot: 'bottom centre',
      settings: row.settings,
      props: built.map((item) => {
        const stem = (item.build.files[0]?.name ?? `models/${propSlug(item.name)}.glb`).replace(/^models\//, '').replace(/\.[^.]+$/, '');
        return { name: item.name, description: item.description, height_m: item.height_m, faces: item.build.faces, files: item.build.files.map((file) => file.name), icon: `icons/${stem}.png`, concept: `concepts/${stem}.png` };
      }),
    };
  }

  /** The pack as a zip: `models/`, `icons/` (the cut-outs), `concepts/`, `pack.json`, `LICENCES.txt`, `README.txt`. */
  zip(row: PackRow): { name: string; stream: Readable } {
    const built = row.items.filter((item) => item.build.state === 'built' && item.build.files.length > 0);
    if (built.length === 0) throw new ApiError(409, 'conflict', 'Nothing is built yet');
    const jobs = this.api().jobs;
    const file = (path: string | null) => async (): Promise<Readable | null> => (path && existsSync(path) ? createReadStream(path) : null);
    const picture = (jobId: string | null): string | null => {
      const record = jobId ? jobs.get(jobId) : null;
      return record ? jobs.file(record, 'image.png') : null;
    };
    const entries: ZipStreamEntry[] = [];
    const manifest = this.manifest(row);
    for (const item of built) {
      for (const entry of item.build.files) entries.push({ path: entry.name, data: file(join(this.dir(row.id), entry.name)) });
      const stem = (item.build.files[0] as PropFile).name.replace(/^models\//, '').replace(/\.[^.]+$/, '');
      const icon = picture(item.build.cutout_job);
      const concept = picture(item.concept.job_id);
      if (icon) entries.push({ path: `icons/${stem}.png`, data: file(icon) });
      if (concept) entries.push({ path: `concepts/${stem}.png`, data: file(concept) });
    }
    entries.push({ path: 'pack.json', data: Buffer.from(JSON.stringify(manifest, null, 2)) });
    entries.push({ path: 'LICENCES.txt', data: Buffer.from(propLicenceText(row.title, String(manifest.made_at).slice(0, 10))) });
    entries.push({ path: 'README.txt', data: Buffer.from(README(row.title)) });
    return { name: `${propSlug(row.title)}-props.zip`, stream: zipStream(entries) };
  }

  // ---- the driver -----------------------------------------------------------------------------------------

  /** Make sure the pack's driver runs; a running one looks at the pack again when it would have ended. */
  private kick(id: string): void {
    if (this.stopped) return;
    const running = this.drivers.get(id);
    if (running) {
      running.again = true;
      return;
    }
    const driver = { abort: new AbortController(), again: false };
    this.drivers.set(id, driver);
    void this.drive(id, driver.abort.signal)
      .catch((error: unknown) => {
        if (error instanceof Aborted || this.stopped) return;
        this.ctx.log.error({ err: error, pack: id }, 'prop shop: a pack stopped on an unexpected error');
        this.mutate(id, (pack) => {
          if (!ACTIVE.includes(pack.state)) return;
          pack.state = 'failed';
          pack.error = toApiError(error).message.slice(0, 400);
          pack.message = null;
          pack.finished_at = nowS();
        });
      })
      .finally(() => {
        this.building.delete(id);
        this.drivers.delete(id);
        const pack = this.store.get(id);
        if (!this.stopped && pack && ACTIVE.includes(pack.state) && (driver.again || !driver.abort.signal.aborted)) this.kick(id);
      });
  }

  private async drive(id: string, signal: AbortSignal): Promise<void> {
    for (;;) {
      if (signal.aborted || this.stopped) throw new Aborted();
      const pack = this.store.get(id);
      if (!pack) return;
      if (pack.state === 'planning') await this.plan(pack, signal);
      else if (pack.state === 'concepts') await this.draw(pack, signal);
      else if (pack.state === 'waiting') await this.waitForNight(pack, signal);
      else if (pack.state === 'building') await this.buildAll(pack, signal);
      else return;
    }
  }

  /** The pack's owner, looked up now: a disabled key or user stops their packs. */
  private ownerOf(row: PackRow): Principal {
    if (row.key_id) {
      const key = this.ctx.keys.get(row.key_id);
      if (key && this.ctx.keys.usable(key)) return { kind: 'key', key: this.ctx.keys.cap(key) };
    } else if (row.user_id) {
      const user = this.ctx.users.get(row.user_id);
      if (user && !user.disabled) return { kind: 'session', user, sessionHash: '', csrf: '', expiresAt: 0 };
    }
    throw new ApiError(401, 'unauthorized', 'The account or key that started this pack no longer exists');
  }

  private caller(row: PackRow, batch: boolean): { caller: Caller; principal: Principal } {
    const principal = this.ownerOf(row);
    return { principal, caller: { principal, cls: this.api().jobs.classFor(principal, batch ? 'batch' : undefined), incognito: null } };
  }

  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(new Aborted());
      const timer = setTimeout(done, ms);
      timer.unref();
      function done(): void {
        signal.removeEventListener('abort', stop);
        resolve();
      }
      function stop(): void {
        clearTimeout(timer);
        reject(new Aborted());
      }
      signal.addEventListener('abort', stop, { once: true });
    });
  }

  /** Submit, waiting for room while the kind's queue is full (`max_active`): other people's jobs come first. */
  private async submit<T>(make: () => T | Promise<T>, signal: AbortSignal): Promise<T> {
    const deadline = Date.now() + this.config().step_timeout_min * 60_000;
    for (;;) {
      if (signal.aborted) throw new Aborted();
      try {
        return await make();
      } catch (error) {
        const api = toApiError(error);
        if (api.code !== 'rate_limited' || Date.now() > deadline) throw api;
        await this.sleep(this.options.test?.retryMs ?? 4000, signal);
      }
    }
  }

  /** Wait for a job to end; the finished record. A stop of the pack ends the wait (the job is cancelled by `cancel`). */
  private async finished(jobId: string, signal: AbortSignal): Promise<JobRecord> {
    const jobs = this.api().jobs;
    const timeoutMs = this.config().step_timeout_min * 60_000;
    let stop = (): void => undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      stop = () => reject(new Aborted());
      signal.addEventListener('abort', stop, { once: true });
    });
    try {
      if (signal.aborted) throw new Aborted();
      return await Promise.race([jobs.wait(jobId, timeoutMs), aborted]);
    } catch (error) {
      if (error instanceof Aborted) throw error;
      // Too long: the job is stopped so the pack can move on.
      await this.cancelJob(jobId);
      throw new ApiError(504, 'upstream_error', `It waited more than ${this.config().step_timeout_min} minutes and was stopped`);
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }

  private failure(job: JobRecord): string {
    return (job.state === 'cancelled' ? 'It was cancelled' : (job.error?.message ?? 'The job failed')).slice(0, 300);
  }

  // ---- step 1: the list -----------------------------------------------------------------------------------

  private async plan(pack: PackRow, signal: AbortSignal): Promise<void> {
    const fail = (message: string): void => {
      this.mutate(pack.id, (row) => {
        if (row.state !== 'planning') return;
        row.state = 'failed';
        row.error = message;
        row.message = null;
        row.finished_at = nowS();
      });
    };
    let answer: string;
    try {
      const principal = this.ownerOf(pack);
      if (!principalAllows(principal, 'llm')) throw new ApiError(403, 'forbidden', 'Writing the prop list uses the language model: this needs the llm scope');
      const admission = this.ctx.llm.admit(principal, this.config().planner_model ?? undefined, 'interactive');
      const result = await this.ctx.llm.runJson({
        admission,
        requestId: `req_prp${randomId(17)}`,
        route: PROP_SHOP_ROUTES.packs,
        kind: 'chat',
        body: { model: admission.model.id, messages: propPlannerMessages(pack.prompt, pack.style.count, pack.style.given || undefined), max_tokens: 3000, temperature: 0.8, chat_template_kwargs: { enable_thinking: false } },
        clientIp: null,
        incognito: false,
        signal: AbortSignal.any([signal, AbortSignal.timeout(300_000)]),
      });
      const content = (result.body as { choices?: { message?: { content?: unknown } }[] }).choices?.[0]?.message?.content;
      answer = typeof content === 'string' ? content : '';
    } catch (error) {
      if (signal.aborted) throw new Aborted();
      return fail(`The prop list could not be written: ${toApiError(error).message}`.slice(0, 400));
    }
    const plan = parsePropPlan(answer, pack.style.count);
    if (!plan) return fail('The language model did not answer with a usable list. Try again, or write the list yourself.');
    this.mutate(pack.id, (row) => {
      if (row.state !== 'planning') return;
      if (plan.title) row.title = plan.title;
      row.style.sentence = row.style.given || plan.style || row.prompt.replace(/\s+/g, ' ').slice(0, PROP_SHOP_LIMITS.styleMax);
      row.style.palette = plan.palette;
      row.items = plan.props.map((prop) => this.newItem(prop));
      row.state = 'concepts';
      row.message = 'Painting the style reference';
    });
  }

  // ---- step 2: the pictures -------------------------------------------------------------------------------

  private async draw(pack: PackRow, signal: AbortSignal): Promise<void> {
    const api = this.api();
    const size = this.config().concept_size;
    // The reference picture first: every concept is painted from it, so the set matches.
    if (pack.style.reference_state === 'pending' || pack.style.reference_state === 'drawing') {
      let jobId = pack.style.reference_job;
      try {
        if (!jobId || !api.jobs.get(jobId)) {
          const { caller } = this.caller(pack, false);
          const [record] = await this.submit(() => api.gen.images(caller, { prompt: propReferencePrompt(pack.style.sentence, pack.prompt), width: size, height: size, seed: pack.style.seed, name: `${pack.title}: style`.slice(0, 80) }), signal);
          jobId = (record as JobRecord).id;
          this.mutate(pack.id, (row) => {
            row.style.reference_job = jobId;
            row.style.reference_state = 'drawing';
          });
        }
        const done = await this.finished(jobId, signal);
        this.mutate(pack.id, (row) => {
          if (row.style.reference_job !== jobId) return;
          row.style.reference_state = done.state === 'succeeded' ? 'ready' : 'failed';
          row.message = 'Painting concepts';
        });
      } catch (error) {
        if (error instanceof Aborted) throw error;
        // Without a reference the concepts are painted from the style sentence alone.
        this.mutate(pack.id, (row) => {
          row.style.reference_state = 'failed';
          row.message = 'Painting concepts';
        });
        this.ctx.log.warn({ pack: pack.id, error: toApiError(error).message }, 'prop shop: the style reference could not be painted');
      }
      return;
    }
    const waiting = pack.items.filter((item) => item.concept.state === 'pending' || item.concept.state === 'drawing');
    if (waiting.length === 0) {
      this.mutate(pack.id, (row) => {
        if (row.state !== 'concepts' || row.items.some((item) => item.concept.state === 'pending' || item.concept.state === 'drawing')) return;
        row.state = 'review';
        row.message = null;
      });
      return;
    }
    const queue = [...waiting];
    const worker = async (): Promise<void> => {
      for (let item = queue.shift(); item; item = queue.shift()) await this.drawOne(pack.id, item.key, signal);
    };
    await Promise.all(Array.from({ length: Math.min(PROP_SHOP_LIMITS.conceptsAtOnce, queue.length) }, worker));
  }

  private async drawOne(packId: string, key: string, signal: AbortSignal): Promise<void> {
    const api = this.api();
    const pack = this.store.get(packId);
    const item = pack?.items.find((entry) => entry.key === key);
    if (!pack || !item || (item.concept.state !== 'pending' && item.concept.state !== 'drawing')) return;
    const attempt = item.concept.attempt;
    const settle = (state: 'ready' | 'failed', error: string | null, jobId: string | null): void => {
      this.mutate(packId, (row) => {
        const entry = row.items.find((candidate) => candidate.key === key);
        // Painted again meanwhile: this result belongs to an older try.
        if (!entry || entry.concept.attempt !== attempt) return;
        entry.concept = { state, job_id: jobId ?? entry.concept.job_id, attempt, error };
      });
    };
    let jobId = item.concept.job_id;
    try {
      if (!jobId || !api.jobs.get(jobId)) {
        const { caller } = this.caller(pack, false);
        const size = this.config().concept_size;
        const reference = pack.style.reference_state === 'ready' && pack.style.reference_job ? [pack.style.reference_job] : [];
        const index = pack.items.findIndex((entry) => entry.key === key);
        const [record] = await this.submit(
          () => api.gen.images(caller, {
            prompt: propConceptPrompt(item, pack.style.sentence, reference.length > 0),
            width: size,
            height: size,
            seed: (pack.style.seed + (index + 1) * 101 + attempt * 7919) % 2_147_483_647,
            name: `${pack.title}: ${item.name}`.slice(0, 80),
            ...(reference.length ? { reference_image_ids: reference } : {}),
          }),
          signal,
        );
        jobId = (record as JobRecord).id;
        const submitted = jobId;
        let stale = false;
        this.mutate(packId, (row) => {
          const entry = row.items.find((candidate) => candidate.key === key);
          if (!entry || entry.concept.attempt !== attempt) stale = true;
          else entry.concept = { state: 'drawing', job_id: submitted, attempt, error: null };
        });
        if (stale) return void this.cancelJob(submitted);
      }
      const done = await this.finished(jobId, signal);
      settle(done.state === 'succeeded' ? 'ready' : 'failed', done.state === 'succeeded' ? null : this.failure(done), jobId);
    } catch (error) {
      if (error instanceof Aborted) throw error;
      settle('failed', toApiError(error).message.slice(0, 300), jobId);
    }
  }

  // ---- step 3: the build ----------------------------------------------------------------------------------

  private async waitForNight(pack: PackRow, signal: AbortSignal): Promise<void> {
    const wait = (pack.starts_at ?? 0) - this.today().getTime() / 1000;
    if (wait > 0) return this.sleep(Math.min(wait * 1000, 30_000), signal);
    this.mutate(pack.id, (row) => {
      if (row.state !== 'waiting') return;
      row.state = 'building';
      row.starts_at = null;
      row.message = 'Waiting for a turn in the batch queue';
    });
  }

  private async buildAll(pack: PackRow, signal: AbortSignal): Promise<void> {
    // One pack at a time by default: 3D makes one model at a time anyway.
    while (!this.building.has(pack.id) && this.building.size >= this.config().max_packs_building) {
      this.mutate(pack.id, (row) => {
        if (row.state === 'building') row.message = 'Waiting for another pack to finish';
      });
      await this.sleep(this.options.test?.retryMs ?? 5000, signal);
    }
    this.building.add(pack.id);
    try {
      this.mutate(pack.id, (row) => {
        row.build_started_at ??= nowS();
      });
      this.fileInCollection(pack.id);
      for (;;) {
        const current = this.store.get(pack.id);
        if (!current || current.state !== 'building') return;
        const next = current.items.find((item) => item.approved && item.concept.state === 'ready' && !['built', 'failed', 'none'].includes(item.build.state));
        if (!next) break;
        const total = current.items.filter((item) => item.approved && item.build.state !== 'none').length;
        const done = current.items.filter((item) => item.build.state === 'built' || item.build.state === 'failed').length;
        this.mutate(pack.id, (row) => {
          row.message = `Building ${next.name} (${done + 1} of ${total})`;
        });
        await this.buildOne(pack.id, next.key, signal);
      }
      const finished = this.mutate(pack.id, (row) => {
        if (row.state !== 'building') return;
        const built = row.items.filter((item) => item.build.state === 'built').length;
        const failed = row.items.filter((item) => item.build.state === 'failed').length;
        row.state = built > 0 ? 'done' : 'failed';
        row.finished_at = nowS();
        row.message = built > 0 ? `${built} ${built === 1 ? 'prop' : 'props'} built${failed ? `, ${failed} failed` : ''}` : null;
        row.error = built > 0 ? null : 'No prop could be built. Open a prop to see why.';
      });
      this.fileInCollection(pack.id);
      if (finished) this.ctx.audit.record({ action: 'prop_shop.built', actor: 'system', target: pack.id, detail: { owner: finished.owner, built: finished.items.filter((item) => item.build.state === 'built').length, failed: finished.items.filter((item) => item.build.state === 'failed').length } });
    } finally {
      this.building.delete(pack.id);
    }
  }

  private step(packId: string, key: string, change: (item: StoredItem) => void): StoredItem | null {
    const changed: { item: StoredItem | null } = { item: null };
    this.mutate(packId, (row) => {
      const entry = row.items.find((candidate) => candidate.key === key);
      if (!entry) return;
      change(entry);
      changed.item = entry;
    });
    return changed.item;
  }

  private async buildOne(packId: string, key: string, signal: AbortSignal): Promise<void> {
    const api = this.api();
    const pack = this.store.get(packId);
    let item = pack?.items.find((entry) => entry.key === key) ?? null;
    if (!pack || !item || !pack.settings) return;
    const settings = pack.settings;
    try {
      const { caller, principal } = this.caller(pack, true);
      const jobs = api.jobs;
      const need = (job: JobRecord | null, what: string): JobRecord => {
        if (!job) throw new ApiError(404, 'not_found', `${what} was deleted`);
        if (job.state !== 'succeeded') throw new ApiError(500, 'upstream_error', `${what}: ${this.failure(job)}`);
        return job;
      };
      const pictureOf = (job: JobRecord, what: string): string => {
        const file = jobs.file(job, 'image.png');
        if (!file) throw new ApiError(500, 'upstream_error', `${what} has no picture`);
        return file;
      };
      const concept = need(item.concept.job_id ? jobs.get(item.concept.job_id) : null, 'The concept picture');
      /** A job of an earlier try that can still be used: it exists and did not fail or get cancelled. */
      const usable = (id: string | null): id is string => {
        const job = id ? jobs.get(id) : null;
        return job !== null && job.state !== 'failed' && job.state !== 'cancelled';
      };

      // 1. Background removal.
      let cutoutId = item.build.cutout_job;
      if (!usable(cutoutId)) {
        const record = await this.submit(() => api.gen.cutout(caller, { record: concept }, { name: `${item?.name ?? 'Prop'} (cutout)`.slice(0, 80) }), signal);
        cutoutId = record.id;
      }
      item = this.step(packId, key, (entry) => {
        entry.build = { ...entry.build, state: 'cutout', message: 'Removing the background', cutout_job: cutoutId };
      });
      const cutout = need(await this.finished(cutoutId, signal), 'Background removal');
      const pictures = [pictureOf(cutout, 'The cut-out')];

      // 2. Optional side and back views (docs/MULTIVIEW-3D.md). A view that fails is left out.
      if (settings.multiview && item) {
        this.step(packId, key, (entry) => {
          entry.build = { ...entry.build, state: 'views', message: 'Drawing the side and back views' };
        });
        const size = this.config().concept_size;
        for (const angle of VIEW_ANGLES) {
          try {
            let view = item.build.views.find((entry) => entry.angle === angle) ?? { angle, image_job: null, cutout_job: null };
            if (!usable(view.image_job)) {
              const subject = item.description ? `${item.name}: ${item.description}` : item.name;
              const [record] = await this.submit(() => api.gen.images(caller, { prompt: multiviewPrompt(angle, subject), width: size, height: size, seed: (pack.style.seed + angle.length * 3571) % 2_147_483_647, name: `${item?.name ?? 'Prop'} (${angle})`.slice(0, 80), reference_image_ids: [concept.id], kind: 'view' }), signal);
              view = { ...view, image_job: (record as JobRecord).id };
              this.saveView(packId, key, view);
            }
            const drawn = need(await this.finished(view.image_job as string, signal), `The ${angle} view`);
            if (!usable(view.cutout_job)) {
              const record = await this.submit(() => api.gen.cutout(caller, { record: drawn }, { name: `${item?.name ?? 'Prop'} (${angle}, cutout)`.slice(0, 80) }), signal);
              view = { ...view, cutout_job: record.id };
              this.saveView(packId, key, view);
            }
            pictures.push(pictureOf(need(await this.finished(view.cutout_job as string, signal), `The ${angle} cut-out`), `The ${angle} cut-out`));
          } catch (error) {
            if (error instanceof Aborted) throw error;
            this.ctx.log.warn({ pack: packId, prop: item.name, angle, error: toApiError(error).message }, 'prop shop: a view was left out');
          }
        }
      }

      // 3. The 3D model.
      let modelId = item?.build.model_job ?? null;
      if (!usable(modelId)) {
        const made = await this.submit(() => api.gen.assets(caller, { engine: 'trellis2', seed: pack.style.seed % 1_000_000_000, name: (item?.name ?? 'Prop').slice(0, 80), ...(pictures.length > 1 ? { mode: 'multidiffusion' } : {}) }, pictures), signal);
        modelId = (made[0] as JobRecord).id;
      }
      this.step(packId, key, (entry) => {
        entry.build = { ...entry.build, state: 'model', message: 'Making the 3D model', model_job: modelId };
      });
      const model = need(await this.finished(modelId, signal), 'The 3D model');

      // 4. Workbench exports: reduced, pivot at the bottom, scaled to the prop's height.
      this.step(packId, key, (entry) => {
        entry.build = { ...entry.build, state: 'export', message: 'Exporting' };
      });
      const preset = PROP_PRESETS.find((entry) => entry.id === settings.preset) ?? PROP_PRESETS[1];
      const fresh = this.store.get(packId);
      const height = fresh?.items.find((entry) => entry.key === key)?.height_m ?? item?.height_m ?? 1;
      const taken = new Set((fresh?.items ?? []).filter((entry) => entry.key !== key).flatMap((entry) => entry.build.files.map((file) => file.name.replace(/^models\//, '').replace(/\.[^.]+$/, ''))));
      let stem = propSlug(item?.name ?? 'prop');
      for (let n = 2; taken.has(stem); n += 1) stem = `${propSlug(item?.name ?? 'prop')}-${n}`;
      mkdirSync(join(this.dir(packId), 'models'), { recursive: true });
      const files: PropFile[] = [];
      let faces: number | null = null;
      for (const format of settings.formats) {
        if (signal.aborted) throw new Aborted();
        const options = { target_faces: preset.faces, remove_debris: 0.02, smooth: true, pivot: 'bottom', up_axis: 'Y', height, texture: format === 'stl' ? 'vertex' : TEXTURE[settings.material], texture_size: 1024 };
        const exported = await api.inProcessExportWith(caller, principal, model.id, format, options, this.config().step_timeout_min * 60_000);
        // (Formats that come zipped share an extension: the second one says which it is.)
        const ext = extname(exported.path) || `.${format}`;
        const name = files.some((file) => file.name === `models/${stem}${ext}`) ? `models/${stem}-${format}${ext}` : `models/${stem}${ext}`;
        await copyFile(exported.path, join(this.dir(packId), name));
        files.push({ format, name, bytes: statSync(join(this.dir(packId), name)).size });
        const reported = exported.job.params.result.faces;
        if (typeof reported === 'number') faces = reported;
      }
      this.step(packId, key, (entry) => {
        entry.build = { ...entry.build, state: 'built', message: null, error: null, files, faces: faces ?? preset.faces };
      });
    } catch (error) {
      if (error instanceof Aborted) throw error;
      this.step(packId, key, (entry) => {
        entry.build = { ...entry.build, state: 'failed', message: null, error: toApiError(error).message.slice(0, 300) };
      });
    }
  }

  private saveView(packId: string, key: string, view: { angle: string; image_job: string | null; cutout_job: string | null }): void {
    this.step(packId, key, (entry) => {
      entry.build.views = [...entry.build.views.filter((candidate) => candidate.angle !== view.angle), view];
    });
  }

  /** File the pack's concepts and models in a Library collection named after it (best effort). */
  private fileInCollection(packId: string): void {
    const library = this.options.generators.library;
    const pack = this.store.get(packId);
    if (!library || !pack) return;
    try {
      const principal = this.ownerOf(pack);
      let collection = pack.collection_id;
      if (collection && !this.ctx.db.get('SELECT 1 AS x FROM media_collections WHERE id = ?', collection)) collection = null;
      if (!collection) {
        const name = `Props: ${pack.title}`.slice(0, 60);
        const existing = this.ctx.db.get<{ id: string }>('SELECT id FROM media_collections WHERE owner = ? AND name = ? COLLATE NOCASE', pack.owner, name);
        // Somebody else's pack (an admin acting on it) is not filed in the admin's own library.
        if (principalActor(principal) !== pack.owner) return;
        collection = existing?.id ?? String(library.createCollection(principal, { name, color: 'teal', icon: 'box' }).id);
        this.mutate(packId, (row) => {
          row.collection_id = collection;
        });
      }
      const ids = pack.items.filter((item) => item.approved).flatMap((item) => [item.concept.job_id, item.build.state === 'built' ? item.build.model_job : null]).filter((id): id is string => id !== null);
      if (ids.length) library.addItems(principal, collection, { ids });
    } catch (error) {
      this.ctx.log.debug({ pack: packId, error: toApiError(error).message }, 'prop shop: the pack was not filed in a collection');
    }
  }
}

function README(title: string): string {
  return [
    `${title}`,
    '',
    'models/     one file per prop and format. Y is up, the pivot is at the bottom centre, sizes are in metres.',
    'icons/      the concept of each prop with a transparent background (PNG).',
    'concepts/   the concept pictures as painted.',
    'pack.json   the list of props with their files, heights and face counts.',
    '',
    'Godot 4:    copy the folder into res:// ; .glb files import as scenes.',
    'Unity:      drop the folder into Assets/ ; use the .fbx files, or .glb with the glTFast package.',
    'Unreal 5:   import the .fbx files (or .glb through the Interchange importer); set the import scale to metres.',
    'Blender:    File > Import > glTF 2.0.',
    '',
    'Read LICENCES.txt before you sell or ship these files.',
    '',
  ].join('\n');
}
