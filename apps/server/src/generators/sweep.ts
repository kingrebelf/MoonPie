import { randomInt } from 'node:crypto';
import {
  SWEEP_KINDS, SWEEP_MAX_PENDING_CELLS, clampPriority, planSweep,
  type IncognitoTag, type Scope, type SweepAxis, type SweepCell, type SweepCellPlan, type SweepKind, type SweepPlace, type SweepSummary, type SweepTidyResult, type SweepView,
} from '@moonpie/shared';
import { isAdmin, principalActor, principalAllows, type Principal } from '../auth/principal.js';
import { ApiError } from '../http/errors.js';
import { API_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import { isRecord, nowS } from '../util/misc.js';
import { randomId } from '../util/crypto.js';
import { KIND_SCOPE, type Api } from './api.js';
import { TERMINAL, type JobRecord } from './jobs.js';
import { SOUND_ENGINES, type Caller } from './kinds.js';

/**
 * Compare grids (`/v1/sweeps`): one request becomes one job per cell, every cell an ordinary job of its kind made by
 * the kind's own create code (same validation, same queue, same owner), plus `meta.sweep` with its grid id and place.
 *
 * Fairness: cells run one class below the caller's usual one at best (`standard`, never `interactive`), so a grid never
 * jumps ahead of somebody's single job; a caller may have at most `SWEEP_MAX_PENDING_CELLS` cells waiting or running
 * over all their grids; and the kind's own limits (daily quota, `generators.max_active`) are checked for the whole
 * grid before the first cell is queued, so a grid is queued whole or not at all.
 */

const MIB = 1024 * 1024;
const SWEEP_ID = /^swp_[A-Za-z0-9]{8,40}$/;
const JOB_ID = /^[a-z0-9]{3}_[A-Za-z0-9]{8,40}$/;
const SCOPE_OF: Record<SweepKind, Scope> = { image: 'images', sound: 'sound', video: 'video' };
/** Grids remembered in memory (for incognito grids, whose jobs have no database row, and for the pending cap). */
const REMEMBERED = 500;

interface Remembered {
  id: string;
  owner: string;
  kind: SweepKind;
  axes: SweepAxis[];
  createdAt: number;
  ids: string[];
  incognito: IncognitoTag | null;
}

const bad = (message: string): ApiError => new ApiError(422, 'invalid_request', message);

export class SweepService {
  private readonly grids = new Map<string, Remembered>();

  constructor(readonly api: Api) {}

  private get jobs() {
    return this.api.jobs;
  }

  /** Cells of this owner still waiting or running, over every grid made since the server started. */
  pendingCells(owner: string): number {
    let count = 0;
    for (const grid of this.grids.values()) {
      if (grid.owner !== owner) continue;
      for (const id of grid.ids) if (this.jobs.isActive(id)) count += 1;
    }
    return count;
  }

  private remember(grid: Remembered): void {
    this.grids.set(grid.id, grid);
    while (this.grids.size > REMEMBERED) {
      // Forget the oldest grid that has nothing running (its cells are still in the database).
      const idle = [...this.grids.values()].find((entry) => entry.ids.every((id) => !this.jobs.isActive(id)));
      if (!idle) break;
      this.grids.delete(idle.id);
    }
  }

  /** `POST /v1/sweeps`. */
  create(caller: Caller, body: Record<string, unknown>): { grid: SweepView; jobs: JobRecord[] } {
    const principal = caller.principal as Principal;
    const kind = body.kind;
    if (typeof kind !== 'string' || !(SWEEP_KINDS as readonly string[]).includes(kind)) throw bad(`kind must be one of ${SWEEP_KINDS.join(', ')}`);
    const sweepKind = kind as SweepKind;
    if (!principalAllows(principal, SCOPE_OF[sweepKind])) throw new ApiError(403, 'scope_denied', `this needs the "${SCOPE_OF[sweepKind]}" scope`);
    if (!isRecord(body.request)) throw bad('request must be the create request of that kind (an object)');
    const plan = planSweep(sweepKind, body.axes);
    if ('error' in plan) throw bad(plan.error);
    const owner = principalActor(principal);
    const pending = this.pendingCells(owner);
    if (pending + plan.cells.length > SWEEP_MAX_PENDING_CELLS) {
      throw new ApiError(429, 'rate_limited', `you have ${pending} compare cells waiting; a caller may have at most ${SWEEP_MAX_PENDING_CELLS} at once, so let some finish first`, { retryAfterS: 30 });
    }
    // Every cell shares one seed unless seed is an axis, so a grid compares the axis and nothing else.
    const base: Record<string, unknown> = { ...body.request, variations: 1 };
    if (base.seed === undefined || base.seed === null) base.seed = randomInt(0, 2 ** 31);
    // The whole grid must fit the quota and the kind's queue limit before the first cell is queued.
    const model = this.modelOf(sweepKind, base);
    if (model) this.jobs.admit(principal, sweepKind, model, plan.cells.length, 'The queue is too full for this grid; try fewer cells or wait for jobs to finish');
    const cellCaller: Caller = { ...caller, cls: clampPriority('standard', caller.cls ?? 'interactive') };
    const id = `swp_${randomId(20)}`;
    const made: JobRecord[] = [];
    try {
      for (const cell of plan.cells) {
        const [record] = this.make(sweepKind, cellCaller, { ...base, ...cell.overrides, name: this.nameOf(base, cell) });
        if (!record) throw new ApiError(500, 'internal_error', 'a cell was not created');
        const place: SweepPlace = { id, index: cell.index, x: cell.x, y: cell.y, axes: plan.axes };
        made.push(this.jobs.patchMeta(record, { sweep: place, sweep_label: cell.label }));
      }
    } catch (error) {
      this.rollback(made);
      throw error;
    }
    const grid: Remembered = { id, owner, kind: sweepKind, axes: plan.axes, createdAt: nowS(), ids: made.map((record) => record.id), incognito: caller.incognito ?? null };
    this.remember(grid);
    return { grid: this.render(principal, id, made), jobs: made };
  }

  private make(kind: SweepKind, caller: Caller, request: Record<string, unknown>): JobRecord[] {
    if (kind === 'image') return this.api.gen.images(caller, request);
    if (kind === 'sound') return this.api.gen.sounds(caller, request);
    return this.api.gen.videos(caller, request);
  }

  private modelOf(kind: SweepKind, request: Record<string, unknown>): string | null {
    if (kind === 'image') return 'image';
    if (kind === 'video') return 'video';
    const engine = request.engine === undefined || request.engine === null ? 'moss' : String(request.engine);
    return engine in SOUND_ENGINES ? SOUND_ENGINES[engine as keyof typeof SOUND_ENGINES].model : null;
  }

  /** A cell's name: the request's name (or nothing) plus the cell's label, so the gallery tells the cells apart. */
  private nameOf(base: Record<string, unknown>, cell: SweepCellPlan): string {
    const given = typeof base.name === 'string' ? base.name.trim() : '';
    const label = cell.label.replace(/\s+/g, ' ');
    return (given ? `${given} · ${label}` : `Compare · ${label}`).slice(0, 80);
  }

  /** Undo a grid that failed half-way: cancel and delete the cells already made. */
  private rollback(made: JobRecord[]): void {
    for (const record of made) void this.discard(record);
  }

  /** Delete a cell now, or cancel it and delete it once it has stopped. Resolves 'deleted' or 'cancelled'. */
  private async discard(record: JobRecord): Promise<'deleted' | 'cancelled'> {
    if (!this.jobs.isActive(record.id)) {
      this.jobs.remove(record);
      return 'deleted';
    }
    const stopped = await this.jobs.cancel(record.id).catch(() => record);
    if (!this.jobs.isActive(stopped.id)) {
      this.jobs.remove(this.jobs.get(stopped.id) ?? stopped);
      return 'cancelled';
    }
    void this.jobs.wait(record.id, 600_000).then((finished) => {
      if (!this.jobs.isActive(finished.id)) this.jobs.remove(finished);
    }).catch(() => undefined);
    return 'cancelled';
  }

  /** The cell jobs of a grid this principal may see (the 404 does not tell whether somebody else's grid has the id). */
  private cells(principal: Principal, id: string, only: SweepKind | null = null): JobRecord[] {
    if (!SWEEP_ID.test(id)) throw new ApiError(404, 'not_found', 'Unknown grid id');
    // A grid made since the server started knows all its cells; only an older one needs the (unindexed) database scan,
    // which would otherwise run on every poll of an open grid.
    const remembered = this.grids.get(id);
    const ids = new Set(remembered?.ids ?? []);
    if (!remembered) for (const row of this.api.ctx.db.all<{ id: string }>("SELECT id FROM jobs WHERE json_extract(params, '$.meta.sweep.id') = ?", id)) ids.add(row.id);
    const records = [...ids]
      .map((jobId) => this.jobs.get(jobId))
      .filter((record): record is JobRecord => !!record && this.jobs.visible(principal, record) && principalAllows(principal, KIND_SCOPE[record.kind]) && isRecord(record.params.meta.sweep) && (!only || record.kind === only));
    if (records.length === 0) throw new ApiError(404, 'not_found', 'Unknown grid id');
    return records.sort((a, b) => place(a).index - place(b).index);
  }

  render(principal: Principal, id: string, records?: JobRecord[], only: SweepKind | null = null): SweepView {
    const list = records ?? this.cells(principal, id, only);
    const first = list[0] as JobRecord;
    const cells: SweepCell[] = list.map((record) => ({
      index: place(record).index,
      x: place(record).x,
      y: place(record).y,
      label: typeof record.params.meta.sweep_label === 'string' ? record.params.meta.sweep_label : '',
      job: this.api.view(record) as SweepCell['job'],
    }));
    const axes = place(first).axes;
    return {
      id,
      kind: first.kind as SweepKind,
      axes,
      created_at: Math.min(...list.map((record) => record.createdAt)),
      cells,
      planned: axes.reduce((total, axis) => total * axis.values.length, 1),
      finished: list.filter((record) => TERMINAL.includes(record.state)).length,
    };
  }

  /** `GET /v1/sweeps`: the caller's grids, newest first (an incognito caller: the grids of its incognito session). */
  list(principal: Principal, incognito: IncognitoTag | null, kind: SweepKind | null, limit: number): SweepSummary[] {
    const kinds = (kind ? [kind] : [...SWEEP_KINDS]).filter((entry) => principalAllows(principal, SCOPE_OF[entry]));
    if (kinds.length === 0) return [];
    const groups = new Map<string, JobRecord[]>();
    const add = (record: JobRecord | null): void => {
      if (!record || !this.jobs.visible(principal, record) || !kinds.includes(record.kind as SweepKind) || !isRecord(record.params.meta.sweep)) return;
      const sweepId = place(record).id;
      const group = groups.get(sweepId) ?? [];
      if (!group.some((entry) => entry.id === record.id)) group.push(record);
      groups.set(sweepId, group);
    };
    if (incognito) {
      const owner = principalActor(principal);
      for (const grid of this.grids.values()) {
        if (grid.owner !== owner || grid.incognito?.session !== incognito.session) continue;
        for (const id of grid.ids) add(this.jobs.get(id));
      }
    } else {
      const where = ["json_extract(params, '$.meta.sweep.id') IS NOT NULL", `kind IN (${kinds.map(() => '?').join(',')})`];
      const args: (string | number)[] = [...kinds];
      if (!isAdmin(principal)) {
        where.push(principal.kind === 'key' ? 'key_id = ?' : 'user_id = ?');
        args.push(principal.kind === 'key' ? principal.key.id : principal.user.id);
      }
      const rows = this.api.ctx.db.all<{ id: string }>(`SELECT id FROM jobs WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ?`, ...args, limit * 16);
      for (const row of rows) add(this.jobs.get(row.id));
    }
    return [...groups.entries()]
      .map(([id, records]) => {
        records.sort((a, b) => place(a).index - place(b).index);
        const first = records[0] as JobRecord;
        const cover = records.find((record) => record.state === 'succeeded');
        return {
          id,
          kind: first.kind as SweepKind,
          axes: place(first).axes,
          created_at: Math.min(...records.map((record) => record.createdAt)),
          cells: records.length,
          finished: records.filter((record) => TERMINAL.includes(record.state)).length,
          cover: cover?.id ?? null,
          prompt: typeof first.params.public.prompt === 'string' ? first.params.public.prompt : null,
        };
      })
      .sort((a, b) => b.created_at - a.created_at)
      .slice(0, limit);
  }

  /** `POST /v1/sweeps/{id}/keep` (keep the listed cells, delete the rest) and `DELETE /v1/sweeps/{id}` (keep none). */
  async tidy(principal: Principal, id: string, keep: unknown, only: SweepKind | null = null): Promise<SweepTidyResult> {
    if (!Array.isArray(keep) || keep.length > 16 || keep.some((entry) => typeof entry !== 'string' || !JOB_ID.test(entry))) throw bad('keep must be a list of at most 16 job ids');
    const cells = this.cells(principal, id, only);
    const known = new Set(cells.map((record) => record.id));
    const stranger = (keep as string[]).find((entry) => !known.has(entry));
    if (stranger) throw bad(`${stranger} is not a cell of this grid`);
    const result: SweepTidyResult = { kept: [], deleted: [], cancelled: [] };
    for (const record of cells) {
      if ((keep as string[]).includes(record.id)) {
        result.kept.push(record.id);
        continue;
      }
      const how = await this.discard(record);
      (how === 'deleted' ? result.deleted : result.cancelled).push(record.id);
    }
    const remembered = this.grids.get(id);
    if (remembered) remembered.ids = remembered.ids.filter((entry) => result.kept.includes(entry));
    return result;
  }
}

function place(record: JobRecord): SweepPlace {
  return record.params.meta.sweep as SweepPlace;
}

/**
 * `/v1/sweeps*`. On the `full` and `public-api` listeners any of the image, sound or video scopes opens them and each
 * handler narrows to the grid's kind. `only`: the copy a single-studio page uses (`/api/studio/v1/sweeps` of a
 * `studio:<kind>` listener), which needs that studio's scope and serves grids of its kind only.
 */
export function sweepRoutes(service: SweepService, options: { only?: SweepKind; profiles?: RouteDef['profiles']; prefix?: string } = {}): RouteDef[] {
  const only = options.only ?? null;
  const auth: RouteDef['auth'] = only ? { scope: SCOPE_OF[only] } : { anyScope: ['images', 'sound', 'video'] };
  const prefix = options.prefix ?? '';
  const body = (rc: RouteContext): Record<string, unknown> => (isRecord(rc.req.body) ? rc.req.body : {});
  const id = (rc: RouteContext): string => (rc.req.params as { id: string }).id;
  const who = (rc: RouteContext): Principal => rc.principal as Principal;
  const route = (method: RouteDef['method'], path: string, handler: RouteDef['handler'], extra: Partial<RouteDef> = {}): RouteDef => ({ method, path: `${prefix}${path}`, profiles: options.profiles ?? API_PROFILES, auth, dialect: 'moonpie', handler, ...extra });
  return [
    route('POST', '/v1/sweeps', (rc) => {
      const input = body(rc);
      if (only && input.kind !== only) throw bad(`this studio makes ${only} grids only`);
      const made = service.create(service.api.caller(rc, who(rc)), input);
      void rc.reply.code(202);
      void rc.reply.header('Location', `/v1/sweeps/${made.grid.id}`);
      return { ...made.grid, ids: made.jobs.map((record) => record.id), jobs: made.jobs.map((record) => service.api.view(record)) };
    }, { bodyLimit: 128 * MIB, generation: true }),
    route('GET', '/v1/sweeps', (rc) => {
      const query = rc.req.query as Record<string, string | undefined>;
      const asked = query.kind && (SWEEP_KINDS as readonly string[]).includes(query.kind) ? (query.kind as SweepKind) : null;
      if (only && asked && asked !== only) return { sweeps: [] };
      const limit = Math.max(1, Math.min(50, Math.trunc(Number(query.limit ?? 20)) || 20));
      return { sweeps: service.list(who(rc), rc.incognito ?? null, only ?? asked, limit) };
    }),
    route('GET', '/v1/sweeps/:id', (rc) => service.render(who(rc), id(rc), undefined, only)),
    route('POST', '/v1/sweeps/:id/keep', (rc) => service.tidy(who(rc), id(rc), body(rc).keep, only)),
    route('DELETE', '/v1/sweeps/:id', (rc) => service.tidy(who(rc), id(rc), [], only)),
  ];
}

/** The sweep routes of every single-studio page that has compare grids. */
export function studioSweepRoutes(service: SweepService): RouteDef[] {
  const pages: [string, SweepKind][] = [['images', 'image'], ['sound', 'sound'], ['video', 'video']];
  return pages.flatMap(([studio, kind]) => sweepRoutes(service, { only: kind, profiles: [`studio:${studio}` as RouteDef['profiles'][number]], prefix: '/api/studio' }));
}
