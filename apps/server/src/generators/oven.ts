/**
 * Oven Window (docs/OVEN-WINDOW.md): the read-only view behind `/oven`. `GET /api/oven` answers the view once;
 * `GET /api/oven/events` keeps it live from the pool's event stream and the job events (no polling by the page):
 * an `oven` event at once, then one after every change (at most two a second) and every few seconds for the
 * temperatures. Scope `monitor:read`, which every signed-in role holds, so a wall screen can be given a viewer
 * account or a key that can change nothing.
 *
 * What a viewer gets: its own jobs with their titles; other people's as a kind and a progress, no words (and not at
 * all with `generators.oven.show_others` off); never an incognito or hidden job.
 */
import { OVEN_ROUTES, ovenHeat, type MonitorSnapshot, type OvenGpu, type OvenJob, type OvenJobKind, type OvenModel, type OvenView, type PoolSnapshot } from '@moonpie/shared';
import type { Principal } from '../auth/principal.js';
import { ApiError } from '../http/errors.js';
import { ADMIN_PROFILES, type RouteDef } from '../http/registry.js';
import { monitorHooks } from '../monitor/hooks.js';
import { nowS } from '../util/misc.js';
import { sseEvent } from '../util/sse.js';
import type { Api } from './api.js';
import { isMine, type JobRecord, type MineScope } from './jobs.js';

/** Least time between two pushes to one screen, and how often the temperatures are refreshed without any change. */
const MIN_GAP_MS = 500;
const REFRESH_MS = 5000;

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** The job's name, else the start of its prompt (the words the Studio's cards show). */
export function ovenTitle(record: Pick<JobRecord, 'kind' | 'params'>): string | null {
  const pub = record.params.public as Record<string, unknown>;
  const name = text(record.params.meta.name);
  const prompt = text(pub.prompt) || text(pub.input) || (record.kind === 'music' ? text(pub.lyrics).replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim() : '');
  const title = (name || prompt).trim();
  if (!title) return null;
  return title.length > 60 ? `${title.slice(0, 58)}…` : title;
}

/** A model's short name: the manifest title up to its first colon ("TRELLIS.2: image to 3D" reads "TRELLIS.2"). */
export function shortTitle(title: string | undefined, fallback: string): string {
  const cut = (title ?? '').split(/[:(]/)[0]?.trim() ?? '';
  return cut && !/fake|dev worker/i.test(cut) ? cut.slice(0, 40) : fallback;
}

export interface OvenSources {
  pool: PoolSnapshot;
  monitor: MonitorSnapshot | null;
  /** Every job the server holds now. */
  active: { record: JobRecord; position: number; inQueue: boolean }[];
  mine: MineScope;
  modelTitle: (id: string) => string;
  modelKind: (id: string) => OvenModel['kind'];
  options: { pictures: boolean; show_others: boolean };
  now: number;
}

/** The view for one viewer. Pure: everything comes in through `sources`. */
export function composeOven(sources: OvenSources): OvenView {
  const { pool, monitor } = sources;
  let others = 0;
  const jobs: OvenJob[] = [];
  for (const { record, position, inQueue } of sources.active) {
    if (record.incognito || record.params.meta.hidden === true) continue;
    if (record.state !== 'queued' && record.state !== 'loading' && record.state !== 'running') continue;
    const own = isMine(sources.mine, record);
    if (!own && !sources.options.show_others) continue;
    jobs.push({
      key: own ? record.id : `other-${++others}`,
      mine: own,
      id: own ? record.id : null,
      kind: record.kind as OvenJobKind,
      title: own ? ovenTitle(record) : null,
      model: record.model,
      model_title: sources.modelTitle(record.model),
      state: record.state,
      progress: Math.round(Math.max(0, Math.min(1, record.progress)) * 1000) / 1000,
      message: own && record.message && record.message !== 'queued' ? record.message.slice(0, 120) : null,
      gpu: record.state === 'queued' ? null : record.gpu,
      position: record.state === 'queued' && inQueue ? position : null,
      started_at: record.startedAt,
    });
  }
  const readings = new Map((monitor?.gpus ?? []).map((gpu) => [gpu.index, gpu]));
  const gpus: OvenGpu[] = pool.gpus.map((gpu) => {
    const reading = readings.get(gpu.index);
    const models: OvenModel[] = [];
    for (const replica of pool.llm_replicas) {
      const on = replica.gpus?.length ? replica.gpus : replica.gpu === null ? [] : [replica.gpu];
      if (on.includes(gpu.index)) models.push({ id: replica.model, title: sources.modelTitle(replica.model), kind: 'llm', state: replica.state as OvenModel['state'], busy: replica.busy, capacity: replica.capacity });
    }
    for (const replica of pool.replicas) {
      if (!replica.gpus.includes(gpu.index)) continue;
      // Hidden and incognito work is not counted: the model is shown as resident, nothing more.
      const shown = jobs.filter((job) => job.model === replica.model && job.gpu === gpu.index && job.state !== 'queued').length;
      models.push({ id: replica.model, title: sources.modelTitle(replica.model), kind: sources.modelKind(replica.model), state: replica.state, busy: shown, capacity: replica.capacity });
    }
    const temp = reading?.temp_c ?? null;
    const util = reading?.util_pct ?? null;
    return {
      index: gpu.index,
      name: reading?.name ?? gpu.name,
      temp_c: temp,
      util_pct: util,
      power_w: reading?.power_w ?? null,
      vram_used_mb: reading?.vram_used_mb ?? gpu.vram_used_mb ?? null,
      vram_total_mb: reading?.vram_total_mb ?? gpu.vram_total_mb ?? null,
      heat: ovenHeat(temp, util),
      models,
      jobs: jobs.filter((job) => job.gpu === gpu.index && job.state !== 'queued').sort((a, b) => (a.started_at ?? 0) - (b.started_at ?? 0)),
    };
  });
  const placed = new Set(gpus.flatMap((gpu) => gpu.jobs.map((job) => job.key)));
  const trays = jobs.filter((job) => !placed.has(job.key)).sort((a, b) => (a.position ?? 999) - (b.position ?? 999));
  const chats = pool.llm_replicas.reduce((sum, replica) => sum + replica.busy, 0);
  return {
    time: sources.now,
    power_w: monitor?.power.total_w ?? null,
    pictures: sources.options.pictures,
    gpus,
    trays,
    baking: placed.size + chats,
    waiting: trays.length,
  };
}

export class Oven {
  constructor(private readonly api: Api) {}

  private get options(): { enabled: boolean; pictures: boolean; show_others: boolean } {
    return this.api.config().oven;
  }

  requireOn(): void {
    if (!this.options.enabled) throw new ApiError(404, 'not_found', 'The Oven Window is switched off on this server (generators.oven.enabled)');
  }

  view(principal: Principal): OvenView {
    const { api } = this;
    const llm = new Set(api.ctx.config.value.models.llm.map((model) => model.id));
    return composeOven({
      pool: api.pool.snapshot(),
      monitor: monitorHooks(api.ctx).monitor?.snapshot() ?? null,
      active: api.jobs.activeJobs(),
      mine: api.jobs.mineOf(principal),
      modelTitle: (id) => (llm.has(id) ? id : shortTitle(api.pool.worker(id)?.manifest.title, id)),
      modelKind: (id) => (llm.has(id) ? 'llm' : ((api.pool.model(id)?.kind as OvenJobKind | undefined) ?? 'image')),
      options: this.options,
      now: nowS(),
    });
  }
}

/** `/api/oven` and its live feed (scope `monitor:read`, the UI listener only). */
export function ovenRoutes(api: Api): RouteDef[] {
  const oven = new Oven(api);
  const auth = { scope: 'monitor:read' } as const;
  return [
    {
      method: 'GET',
      path: OVEN_ROUTES.view,
      profiles: ADMIN_PROFILES,
      auth,
      handler: (rc) => {
        oven.requireOn();
        return oven.view(rc.principal as Principal);
      },
    },
    {
      method: 'GET',
      path: OVEN_ROUTES.events,
      profiles: ADMIN_PROFILES,
      auth,
      stream: true,
      handler: (rc) => {
        oven.requireOn();
        const principal = rc.principal as Principal;
        rc.reply.hijack();
        const res = rc.reply.raw;
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
        let last = '';
        let sentAt = 0;
        let pending: NodeJS.Timeout | null = null;
        const send = (): void => {
          pending = null;
          if (res.writableEnded || res.destroyed) return;
          sentAt = Date.now();
          let body: string;
          try {
            if (!api.config().oven.enabled) {
              res.end(sseEvent({ message: 'The Oven Window was switched off' }, 'off'));
              return;
            }
            const { time: _time, ...view } = oven.view(principal);
            body = JSON.stringify(view);
            if (body === last) return;
            last = body;
            res.write(sseEvent({ time: nowS(), ...view }, 'oven'));
          } catch (error) {
            api.ctx.log.warn({ error: error instanceof Error ? error.message : String(error) }, 'oven view failed');
          }
        };
        // Changes are gathered: a burst of progress events is one push.
        const touch = (): void => {
          if (pending) return;
          pending = setTimeout(send, Math.max(0, MIN_GAP_MS - (Date.now() - sentAt)));
        };
        send();
        api.pool.on('switch', touch);
        api.pool.on('replica', touch);
        api.jobs.on('event', touch);
        const refresh = setInterval(touch, REFRESH_MS);
        const beat = setInterval(() => res.write(': keep-alive\n\n'), 15_000);
        res.on('close', () => {
          clearInterval(refresh);
          clearInterval(beat);
          if (pending) clearTimeout(pending);
          api.pool.off('switch', touch);
          api.pool.off('replica', touch);
          api.jobs.off('event', touch);
        });
      },
    },
  ];
}
