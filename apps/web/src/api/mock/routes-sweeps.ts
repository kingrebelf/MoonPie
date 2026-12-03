/**
 * Compare grids (`/v1/sweeps*`) in the mock: each cell is made through the mock's own create route of its kind, so
 * cells are ordinary mock jobs (queue, gallery, delete). Mirrors `apps/server/src/generators/sweep.ts`.
 */
import { SWEEP_KINDS, SWEEP_MAX_PENDING_CELLS, planSweep } from '@moonpie/shared';
import type { JobView, SweepAxis, SweepCell, SweepCreated, SweepKind, SweepSummary, SweepTidyResult, SweepView } from '@moonpie/shared';
import { err, json } from './router';
import type { Ctx, Router } from './router';
import type { World } from './world';

const CREATE: Record<SweepKind, string> = { image: '/v1/images/generations', sound: '/v1/sounds', video: '/v1/videos' };
const STUDIO_PREFIX = '/api/studio';

interface Grid {
  id: string;
  kind: SweepKind;
  axes: SweepAxis[];
  created: number;
  cells: { index: number; x: number; y: number; label: string; id: string }[];
}

export function registerSweeps(router: Router, world: World): void {
  const grids = new Map<string, Grid>();
  let seq = 0;

  /** Call another mock route as part of this request (same headers, so incognito carries over). */
  const call = async (ctx: Ctx, method: string, path: string, body: Record<string, unknown> = {}): Promise<Response> => {
    const hit = router.match(method, path);
    if (!hit) return err(404, 'not_found', 'Not found');
    return hit.handler({ ...ctx, method, path, params: hit.params, body, query: new URLSearchParams() });
  };
  const jobOf = async (ctx: Ctx, id: string): Promise<JobView | null> => {
    const res = await call(ctx, 'GET', `/v1/jobs/${id}`);
    return res.ok ? ((await res.json()) as JobView) : null;
  };
  const busy = (job: JobView): boolean => job.state === 'queued' || job.state === 'loading' || job.state === 'running';

  const render = async (ctx: Ctx, grid: Grid): Promise<SweepView> => {
    const cells: SweepCell[] = [];
    for (const cell of grid.cells) {
      const job = await jobOf(ctx, cell.id);
      if (job) cells.push({ index: cell.index, x: cell.x, y: cell.y, label: cell.label, job: job as SweepCell['job'] });
    }
    return {
      id: grid.id, kind: grid.kind, axes: grid.axes, created_at: grid.created, cells,
      planned: grid.axes.reduce((n, axis) => n * axis.values.length, 1), finished: cells.filter((cell) => !busy(cell.job)).length,
    };
  };
  const gridOf = (ctx: Ctx): Grid => {
    const grid = grids.get(ctx.params['id'] ?? '');
    if (!grid) throw new Error('not_found');
    return grid;
  };
  const guarded = (fn: (ctx: Ctx) => Promise<Response>) => async (ctx: Ctx): Promise<Response> => {
    try {
      return await fn(ctx);
    } catch (e) {
      if (e instanceof Error && e.message === 'not_found') return err(404, 'not_found', 'Unknown grid id');
      throw e;
    }
  };

  const create = async (ctx: Ctx): Promise<Response> => {
    const kind = ctx.body['kind'];
    if (typeof kind !== 'string' || !(SWEEP_KINDS as readonly string[]).includes(kind)) return err(422, 'invalid_request', `kind must be one of ${SWEEP_KINDS.join(', ')}`);
    const request = ctx.body['request'];
    if (!request || typeof request !== 'object' || Array.isArray(request)) return err(422, 'invalid_request', 'request must be the create request of that kind (an object)');
    const plan = planSweep(kind as SweepKind, ctx.body['axes']);
    if ('error' in plan) return err(422, 'invalid_request', plan.error);
    let pending = 0;
    for (const grid of grids.values()) for (const cell of grid.cells) { const job = await jobOf(ctx, cell.id); if (job && busy(job)) pending++; }
    if (pending + plan.cells.length > SWEEP_MAX_PENDING_CELLS) return err(429, 'rate_limited', `you have ${pending} compare cells waiting; a caller may have at most ${SWEEP_MAX_PENDING_CELLS} at once, so let some finish first`, { 'Retry-After': '30' });
    const base = { ...(request as Record<string, unknown>), variations: 1 } as Record<string, unknown>;
    if (base['seed'] === undefined || base['seed'] === null) base['seed'] = Math.floor(Math.random() * 2 ** 31);
    const given = typeof base['name'] === 'string' ? base['name'].trim() : '';
    seq += 1;
    const grid: Grid = { id: `swp_mock${seq.toString(36).padStart(12, '0')}`, kind: kind as SweepKind, axes: plan.axes, created: world.now / 1000, cells: [] };
    const jobs: JobView[] = [];
    for (const cell of plan.cells) {
      const res = await call(ctx, 'POST', CREATE[grid.kind], { ...base, ...cell.overrides, name: (given ? `${given} · ${cell.label}` : `Compare · ${cell.label}`).slice(0, 80) });
      if (!res.ok) {
        for (const made of jobs) await call(ctx, 'DELETE', `/v1/jobs/${made.id}`);
        return res;
      }
      const made = ((await res.json()) as { jobs: JobView[] }).jobs[0] as JobView;
      jobs.push(made);
      grid.cells.push({ index: cell.index, x: cell.x, y: cell.y, label: cell.label, id: made.id });
    }
    grids.set(grid.id, grid);
    const body: SweepCreated = { ...(await render(ctx, grid)), ids: jobs.map((job) => job.id), jobs: jobs as SweepCreated['jobs'] };
    return json(body, 202, { Location: `/v1/sweeps/${grid.id}` });
  };

  const list = async (ctx: Ctx): Promise<Response> => {
    const kind = ctx.query.get('kind');
    const out: SweepSummary[] = [];
    for (const grid of [...grids.values()].reverse()) {
      if (kind && grid.kind !== kind) continue;
      const view = await render(ctx, grid);
      if (!view.cells.length) continue;
      const cover = view.cells.find((cell) => cell.job.state === 'succeeded');
      out.push({ id: grid.id, kind: grid.kind, axes: grid.axes, created_at: grid.created, cells: view.cells.length, finished: view.finished, cover: cover?.job.id ?? null, prompt: typeof view.cells[0]?.job.params['prompt'] === 'string' ? (view.cells[0].job.params['prompt'] as string) : null });
    }
    return json({ sweeps: out.slice(0, 20) });
  };

  const tidy = async (ctx: Ctx, keep: string[]): Promise<Response> => {
    const grid = gridOf(ctx);
    const unknown = keep.find((id) => !grid.cells.some((cell) => cell.id === id));
    if (unknown) return err(422, 'invalid_request', `${unknown} is not a cell of this grid`);
    const result: SweepTidyResult = { kept: [], deleted: [], cancelled: [] };
    for (const cell of grid.cells) {
      if (keep.includes(cell.id)) { result.kept.push(cell.id); continue; }
      const job = await jobOf(ctx, cell.id);
      if (!job) continue;
      if (busy(job)) { await call(ctx, 'POST', `/v1/jobs/${cell.id}/cancel`); result.cancelled.push(cell.id); } else result.deleted.push(cell.id);
      await call(ctx, 'DELETE', `/v1/jobs/${cell.id}`);
    }
    grid.cells = grid.cells.filter((cell) => result.kept.includes(cell.id));
    return json(result);
  };

  for (const prefix of ['', STUDIO_PREFIX]) {
    router.post(`${prefix}/v1/sweeps`, create);
    router.get(`${prefix}/v1/sweeps`, list);
    router.get(`${prefix}/v1/sweeps/:id`, guarded(async (ctx) => {
      // As the server: a grid with no cell left is gone.
      const view = await render(ctx, gridOf(ctx));
      return view.cells.length ? json(view) : err(404, 'not_found', 'Unknown grid id');
    }));
    router.post(`${prefix}/v1/sweeps/:id/keep`, guarded((ctx) => tidy(ctx, Array.isArray(ctx.body['keep']) ? (ctx.body['keep'] as string[]) : [])));
    router.delete(`${prefix}/v1/sweeps/:id`, guarded((ctx) => tidy(ctx, [])));
  }
}
