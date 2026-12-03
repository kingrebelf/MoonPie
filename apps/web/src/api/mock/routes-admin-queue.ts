/**
 * Mock admin job queue (`/api/admin/queue*`), answering as `apps/server/src/generators/admin-queue.ts` does, from the
 * simulation's generator jobs (LLM requests are not generator jobs and are left out). Admin only, decided in `index.ts`.
 */
import { ADMIN_QUEUE_BULK_MAX, ADMIN_QUEUE_UNDO_MAX_S, ADMIN_QUEUE_UNDO_S, PRIORITY_CLASSES } from '@moonpie/shared';
import type { AdminQueueCancelResult, AdminQueueJob, AdminQueueSnapshot, PriorityClass } from '@moonpie/shared';
import { err, json, notFound, sse } from './router';
import type { Router } from './router';
import { recordAudit } from './state';
import type { World, WorldJob } from './world';

const GENERATOR_KINDS = new Set(['image', 'cutout', '3d', 'sound', 'music', 'video', 'avatar', 'voice']);
const OPS: Record<string, string> = { image: 'generate', cutout: 'cutout', '3d': 'generate', sound: 'generate', music: 'compose', video: 'generate', avatar: 'speak', voice: 'speech' };
const PROMPTS = ['A lighthouse at dusk', 'Rain on a tin roof', 'Low-poly fox, game ready', 'Slow push-in on a ringed planet', 'Upbeat chiptune loop', 'Narrate the welcome text', 'Cat purring by a fire'];

export function registerAdminQueue(router: Router, world: World): void {
  /** "Cancel all waiting" requests inside their Undo window. */
  const pendingCancels = new Map<string, { ids: string[]; at: number; timer: ReturnType<typeof setTimeout> }>();
  let batchSeq = 0;
  const kindOf = (job: WorldJob): string | null => {
    const kind = world.model(job.model_id)?.kind ?? null;
    return kind && GENERATOR_KINDS.has(kind) ? kind : null;
  };
  const all = (): WorldJob[] => [...world.running, ...[...world.queues.values()].flat()].filter((job) => kindOf(job) !== null);
  const find = (id: string): WorldJob | undefined => all().find((job) => job.id === id);
  /** The person behind a simulated key: half the keys are the owner's, the rest the operator's (rank 5). */
  const accountOf = (job: WorldJob): { id: string; name: string; rank: number } =>
    [...(job.key_id ?? '')].reduce((sum, c) => sum + c.charCodeAt(0), 0) % 2 === 0 ? { id: 'usr_owner', name: 'owner', rank: 0 } : { id: 'usr_operator', name: 'operator', rank: 5 };
  const view = (job: WorldJob): AdminQueueJob => {
    const kind = kindOf(job) as AdminQueueJob['kind'];
    const running = job.state === 'running';
    const now = world.now / 1000;
    const progress = running && job.started_at !== null && Number.isFinite(job.duration_s) ? Math.min(0.99, (world.now - job.started_at) / 1000 / job.duration_s) : 0;
    return {
      id: job.id, kind, model: job.model_id, op: OPS[kind] ?? 'generate', state: running ? 'running' : job.waiting_for_gpu ? 'loading' : 'queued', class: job.class,
      position: running ? null : job.position || null, movable: !running, cancelling: false, progress, message: running ? 'generating' : job.waiting_for_gpu ? `Loading ${job.model_id}` : 'queued',
      owner: { kind: 'key', id: job.key_id, name: job.key_name, account: accountOf(job) }, label: PROMPTS[parseInt(job.id, 36) % PROMPTS.length] ?? null,
      gpu: running ? (world.replicas.find((r) => r.id === job.replica_id)?.gpus[0] ?? null) : null, replica: running ? job.replica_id : null,
      created_at: job.enqueued_at / 1000, started_at: job.started_at === null ? null : job.started_at / 1000, age_s: Math.max(0, now - job.enqueued_at / 1000),
      waiting_reason: running ? null : job.waiting_for_gpu ? `waiting for ${job.model_id} to load` : 'waiting for a free slot', hidden: false, incognito: false,
      cancel_at: running ? null : ([...pendingCancels.values()].find((p) => p.ids.includes(job.id))?.at ?? null),
    };
  };
  /** `owner=me` (the default): the signed-in owner's jobs only; `all`: everyone's. Models and accounts stay whole. */
  const snapshot = (owner: 'me' | 'all' = 'me'): AdminQueueSnapshot => {
    const jobs = all().map(view).filter((job) => owner === 'all' || job.owner.account?.id === 'usr_owner');
    const models = [...new Set(jobs.map((job) => job.model))].sort();
    return {
      jobs,
      models: models.map((model) => {
        const waiting = jobs.filter((job) => job.model === model && job.state !== 'running');
        const capacity = Math.max(1, world.model(model)?.capacity ?? 1);
        return { model, waiting: waiting.length, running: jobs.filter((job) => job.model === model && job.state === 'running').length, capacity, free_slots: world.freeSlots(model), oldest_wait_s: waiting.reduce((max, job) => Math.max(max, job.age_s), 0) };
      }),
      totals: { queued: jobs.filter((job) => job.state === 'queued').length, loading: jobs.filter((job) => job.state === 'loading').length, running: jobs.filter((job) => job.state === 'running').length },
      accounts: (() => {
        const rows = new Map<string, { account: string; name: string; priority: PriorityClass; rank: number; waiting: number; running: number }>();
        for (const job of all()) {
          const who = accountOf(job);
          const row = rows.get(who.id) ?? { account: who.id, name: who.name, priority: 'interactive' as PriorityClass, rank: who.rank, waiting: 0, running: 0 };
          if (job.state === 'running') row.running += 1;
          else row.waiting += 1;
          rows.set(who.id, row);
        }
        return [...rows.values()].sort((a, b) => a.rank - b.rank);
      })(),
      generated_at: world.now / 1000,
      owner,
      can_see_all: true,
    };
  };
  const ownerOf = (query: URLSearchParams): 'me' | 'all' => (query.get('owner') === 'all' ? 'all' : 'me');
  /** Put a waiting job at `index` of its model's line and number the line again. */
  const place = (job: WorldJob, index: number | null): number => {
    const q = world.queues.get(job.model_id) ?? [];
    q.splice(q.indexOf(job), 1);
    let at = index ?? q.length;
    if (index === null) {
      const rank = PRIORITY_CLASSES.indexOf(job.class);
      while (at > 0 && PRIORITY_CLASSES.indexOf((q[at - 1] as WorldJob).class) > rank) at--;
    }
    q.splice(at, 0, job);
    q.forEach((entry, i) => (entry.position = i + 1));
    return job.position;
  };
  const cancelOne = (id: string): AdminQueueCancelResult['results'][number] => {
    const job = find(id);
    if (!job) return { id, ok: false, state: null, error: 'Unknown job id' };
    world.cancel(job);
    return { id, ok: true, state: 'cancelled', error: null };
  };
  const waiting = (id: string): WorldJob | Response => {
    const job = find(id);
    if (!job) return notFound('Unknown job id');
    if (job.state !== 'queued') return err(409, 'conflict', 'This job is not waiting in a queue right now (it is running, being prepared or cancelling)');
    return job;
  };

  router.get('/api/admin/queue', (ctx) => json(snapshot(ownerOf(ctx.query))));
  router.get('/api/admin/queue/events', (ctx) =>
    sse(ctx, (sink, onClose) => {
      const owner = ownerOf(ctx.query);
      sink.send(snapshot(owner), 'snapshot');
      onClose(world.onTick(() => sink.send(snapshot(owner), 'snapshot')));
    }),
  );
  router.post('/api/admin/queue/cancel', (ctx) => {
    const ids = ctx.body['ids'];
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > ADMIN_QUEUE_BULK_MAX || !ids.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 80)) {
      return err(400, 'invalid_request', `ids: between 1 and ${ADMIN_QUEUE_BULK_MAX} job ids`);
    }
    const results = [...new Set(ids as string[])].map(cancelOne);
    recordAudit('queue.cancel_many', null, { cancelled: results.filter((r) => r.ok).length });
    return json({ results });
  });
  router.post('/api/admin/queue/cancel-waiting', (ctx) => {
    const { model, account, key, user, undo_s: undoRaw, ...rest } = ctx.body as Record<string, unknown>;
    if (Object.keys(rest).length) return err(400, 'invalid_request', `unknown field ${Object.keys(rest)[0]}`);
    if (model === undefined && account === undefined && key === undefined && user === undefined) return err(400, 'invalid_request', 'name a model, an account, a key or a user');
    const undo = undoRaw === undefined ? ADMIN_QUEUE_UNDO_S : Number(undoRaw);
    if (!Number.isInteger(undo) || undo < 0 || undo > ADMIN_QUEUE_UNDO_MAX_S) return err(400, 'invalid_request', `undo_s: 0 to ${ADMIN_QUEUE_UNDO_MAX_S}`);
    const ids = all()
      .filter((job) => job.state === 'queued' && !job.waiting_for_gpu)
      .filter((job) => (model === undefined || job.model_id === model) && (key === undefined || job.key_id === key) && (account === undefined || accountOf(job).id === account))
      .map((job) => job.id);
    if (ids.length === 0) return notFound('No job is waiting for that');
    const batch = `cw_${(++batchSeq).toString(16).padStart(12, '0')}`;
    const at = world.now / 1000 + undo;
    const timer = setTimeout(() => {
      pendingCancels.delete(batch);
      const cancelled = ids.filter((id) => find(id)?.state === 'queued').map(cancelOne).filter((r) => r.ok).length;
      recordAudit('queue.cancel_waiting_done', batch, { cancelled });
    }, undo * 1000);
    pendingCancels.set(batch, { ids, at, timer });
    recordAudit('queue.cancel_waiting', batch, { filter: { model, account, key, user }, ids });
    return json({ batch, ids, cancel_at: at, undo_s: undo });
  });
  router.post('/api/admin/queue/cancel-waiting/:batch/undo', (ctx) => {
    const batch = ctx.params['batch'] ?? '';
    const pending = pendingCancels.get(batch);
    if (!pending) return notFound('Too late to undo: those jobs were already cancelled (or there is no such request)');
    clearTimeout(pending.timer);
    pendingCancels.delete(batch);
    recordAudit('queue.cancel_waiting_undo', batch, { ids: pending.ids });
    return json({ batch, undone: true, ids: pending.ids });
  });
  router.post('/api/admin/queue/:id/cancel', (ctx) => {
    const id = ctx.params['id'] ?? '';
    if (!find(id)) return notFound('Unknown job id');
    const result = cancelOne(id);
    recordAudit('queue.cancel', id);
    return json({ results: [result] });
  });
  router.post('/api/admin/queue/:id/top', (ctx) => {
    const job = waiting(ctx.params['id'] ?? '');
    if (job instanceof Response) return job;
    job.class = 'interactive';
    const position = place(job, 0);
    recordAudit('queue.move_top', job.id);
    return json({ ok: true, id: job.id, class: job.class, position });
  });
  router.post('/api/admin/queue/:id/priority', (ctx) => {
    const cls = ctx.body['class'];
    if (typeof cls !== 'string' || !(PRIORITY_CLASSES as readonly string[]).includes(cls) || Object.keys(ctx.body).length !== 1) return err(400, 'invalid_request', 'class: one of interactive, standard, batch');
    const job = waiting(ctx.params['id'] ?? '');
    if (job instanceof Response) return job;
    job.class = cls as PriorityClass;
    const position = place(job, null);
    recordAudit('queue.priority', job.id, { class: cls });
    return json({ ok: true, id: job.id, class: job.class, position });
  });
}
