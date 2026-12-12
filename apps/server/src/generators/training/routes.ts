import { TRAINING_ROUTES } from '@moonpie/shared';
import type { Principal } from '../../auth/principal.js';
import { API_PROFILES, type RouteContext, type RouteDef } from '../../http/registry.js';
import { refuseInIncognito } from '../../incognito.js';
import { ADAPTER_UPLOAD_MAX_BYTES } from '@moonpie/shared';
import type { JobService } from '../jobs.js';
import type { TrainingAdapters } from './adapters.js';
import type { TrainingCourses } from './courses.js';
import type { DatasetStore, TrainingSettings } from './datasets.js';
import type { TrainingRuns } from './runs.js';

const MIB = 1024 * 1024;

const q = (rc: RouteContext, name: string): string | undefined => {
  const value = (rc.req.query as Record<string, string | string[] | undefined>)[name];
  return Array.isArray(value) ? value[0] : value;
};
const int = (value: string | undefined, fallback: number, min: number, max: number): number => {
  const parsed = Number(value);
  return value === undefined || value === '' || !Number.isFinite(parsed) ? fallback : Math.max(min, Math.min(max, Math.trunc(parsed)));
};
const id = (rc: RouteContext): string => (rc.req.params as { id: string }).id;

/**
 * The Training studio's API (`/v1/training/*`, scope `training`, docs/TRAINING.md) on the `full` and `public-api`
 * listeners. Datasets and runs are their owner's (admins see all). Nothing here works in incognito: training data, runs
 * and their models are stored by design.
 */
export function trainingRoutes(deps: { datasets: DatasetStore; runs: TrainingRuns; adapters: TrainingAdapters; courses: TrainingCourses; jobs: JobService; settings: () => TrainingSettings }): RouteDef[] {
  const { datasets, runs, adapters, courses, jobs } = deps;
  const routes: RouteDef[] = [];
  const add = (method: RouteDef['method'], path: string, handler: (rc: RouteContext, who: Principal) => unknown, options: { bodyLimit?: number; generation?: boolean; stream?: boolean; write?: boolean } = {}): void => {
    routes.push({
      method,
      path,
      profiles: API_PROFILES,
      auth: { scope: 'training' },
      dialect: 'moonpie',
      ...(options.bodyLimit ? { bodyLimit: options.bodyLimit } : {}),
      ...(options.generation ? { generation: true } : {}),
      ...(options.stream ? { stream: true } : {}),
      handler: (rc) => {
        if (options.write) refuseInIncognito(rc, 'Training data and runs');
        return handler(rc, rc.principal as Principal);
      },
    });
  };
  const caller = (rc: RouteContext, who: Principal) => ({ principal: who, cls: jobs.classFor(who, rc.req.headers['x-moonpie-priority']) });
  const body = (rc: RouteContext): unknown => rc.req.body ?? {};

  add('GET', TRAINING_ROUTES.info, (_rc, who) => runs.info(who));
  add('POST', TRAINING_ROUTES.estimate, (rc, who) => runs.estimate(who, body(rc)));

  // Datasets
  add('GET', TRAINING_ROUTES.datasets, (rc, who) =>
    datasets.list(who, { q: q(rc, 'q') || undefined, format: q(rc, 'format') || undefined, state: q(rc, 'state') || undefined, tag: q(rc, 'tag') || undefined, modality: q(rc, 'modality') || undefined, limit: int(q(rc, 'limit'), 50, 1, 500), offset: int(q(rc, 'offset'), 0, 0, 1_000_000) }),
  );
  // Base64 inflates by a third; the configured limit is checked again on the decoded file.
  add('POST', TRAINING_ROUTES.datasetUpload, async (rc, who) => rc.reply.status(201).send(await datasets.upload(caller(rc, who), rc.req.body, rc.req.headers['content-type'])), {
    bodyLimit: Math.ceil(deps.settings().upload_max_mb * MIB * 1.37) + MIB,
    write: true,
  });
  add('POST', TRAINING_ROUTES.datasetImport, (rc, who) => rc.reply.status(202).send(datasets.import(caller(rc, who), body(rc))), { write: true, generation: true });
  add('POST', TRAINING_ROUTES.datasetSynthesize, (rc, who) => rc.reply.status(202).send(datasets.synthesize(caller(rc, who), body(rc))), { write: true, generation: true });
  add('POST', TRAINING_ROUTES.datasetMix, async (rc, who) => rc.reply.status(201).send(await datasets.mix(caller(rc, who), body(rc))), { write: true });
  add('GET', TRAINING_ROUTES.dataset, (rc, who) => datasets.get(who, id(rc)));
  add('PATCH', TRAINING_ROUTES.dataset, (rc, who) => datasets.patch(who, id(rc), body(rc)), { write: true });
  add('DELETE', TRAINING_ROUTES.dataset, (rc, who) => datasets.remove(who, id(rc)), { write: true });
  add('GET', TRAINING_ROUTES.datasetRows, (rc, who) => datasets.rows(who, id(rc), int(q(rc, 'offset'), 0, 0, 100_000_000), int(q(rc, 'limit'), 20, 1, 500), q(rc, 'raw') === '1' || q(rc, 'raw') === 'true'));
  add('POST', '/v1/training/datasets/:id/cancel', (rc, who) => datasets.cancel(who, id(rc)));

  // Runs
  add('GET', TRAINING_ROUTES.runs, (rc, who) => runs.list(who, { state: q(rc, 'state') || undefined, limit: int(q(rc, 'limit'), 50, 1, 500), offset: int(q(rc, 'offset'), 0, 0, 1_000_000) }));
  add('POST', TRAINING_ROUTES.runs, (rc, who) => rc.reply.status(201).send(runs.create(caller(rc, who), body(rc))), { write: true, generation: true });
  add('GET', TRAINING_ROUTES.run, (rc, who) => runs.view(runs.requireRun(who, id(rc))));
  add('DELETE', TRAINING_ROUTES.run, (rc, who) => runs.remove(who, id(rc)), { write: true });
  add(
    'GET',
    TRAINING_ROUTES.runMetrics,
    (rc, who) => {
      const after = int(q(rc, 'after'), -1, -1, Number.MAX_SAFE_INTEGER);
      if (/text\/event-stream/i.test(String(rc.req.headers.accept ?? ''))) return runs.streamMetrics(rc, who, id(rc), after);
      return runs.metrics(who, id(rc), after, int(q(rc, 'limit'), 5000, 1, 100_000));
    },
    { stream: true },
  );
  add('GET', TRAINING_ROUTES.runLogs, (rc, who) => runs.logs_(who, id(rc), int(q(rc, 'tail'), 200, 1, 10_000)));
  add('POST', TRAINING_ROUTES.runCancel, (rc, who) => runs.cancel(who, id(rc)));
  add('POST', TRAINING_ROUTES.runResume, (rc, who) => rc.reply.status(201).send(runs.resume(caller(rc, who), id(rc), body(rc))), { write: true, generation: true });
  add('POST', TRAINING_ROUTES.runSample, async (rc, who) => {
    const result = await runs.sample(caller(rc, who), id(rc), body(rc), int(q(rc, 'wait'), 300, 0, 1800));
    return result.state === 'running' ? rc.reply.status(202).send(result) : result;
  }, { generation: true });
  // Teaching courses: a teacher teaches a student chosen skills, round by round.
  add('GET', TRAINING_ROUTES.courses, (_rc, who) => courses.list(who));
  add('POST', TRAINING_ROUTES.courses, (rc, who) => rc.reply.status(201).send(courses.create(caller(rc, who), body(rc))), { write: true, generation: true });
  add('GET', TRAINING_ROUTES.course, (rc, who) => courses.get(who, id(rc)));
  add('DELETE', TRAINING_ROUTES.course, (rc, who) => courses.remove(who, id(rc)), { write: true });
  add('POST', TRAINING_ROUTES.courseCancel, (rc, who) => courses.cancel(who, id(rc)));
  add('POST', TRAINING_ROUTES.courseResume, (rc, who) => courses.resume(caller(rc, who), id(rc)), { write: true, generation: true });
  // Outside adapters and mixing: run-like records (origin import / mix).
  add('POST', TRAINING_ROUTES.adapterImport, (rc, who) => rc.reply.status(202).send(adapters.importHub(caller(rc, who), body(rc))), { write: true, generation: true });
  add('POST', TRAINING_ROUTES.adapterUpload, (rc, who) => rc.reply.status(202).send(adapters.upload(caller(rc, who), body(rc))), {
    bodyLimit: Math.ceil(Math.min(ADAPTER_UPLOAD_MAX_BYTES, deps.settings().upload_max_mb * MIB) * 1.37) + MIB,
    write: true,
    generation: true,
  });
  add('POST', TRAINING_ROUTES.adapterMix, (rc, who) => rc.reply.status(202).send(adapters.mix(caller(rc, who), body(rc))), { write: true, generation: true });
  add('POST', TRAINING_ROUTES.runExport, (rc, who) => rc.reply.status(202).send(runs.export(caller(rc, who), id(rc), body(rc))), { write: true, generation: true });

  return routes;
}
