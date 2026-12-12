import { join } from 'node:path';
import type { Principal } from '../../auth/principal.js';
import type { AppContext } from '../../context.js';
import type { PoolScheduler } from '../../pool/scheduler.js';
import { randomId } from '../../util/crypto.js';
import { errorMessage } from '../../util/misc.js';
import type { GeneratorsConfig } from '../files.js';
import type { JobRecord, JobService } from '../jobs.js';
import type { Generators } from '../kinds.js';
import { TrainingAdapters } from './adapters.js';
import { ImageLoras, imageLoraRoutes } from './image-loras.js';
import { TrainingCourses } from './courses.js';
import { DatasetStore, type TrainingSettings } from './datasets.js';
import { trainingRoutes } from './routes.js';
import { TrainingRuns, type ModelRegistrar } from './runs.js';
import { createDatasetLibrary, type DatasetLibraryService } from './library/index.js';
import type { TeacherCall } from './synth.js';

export { DatasetStore } from './datasets.js';
export { TrainingAdapters } from './adapters.js';
export { TrainingRuns } from './runs.js';
export { ImageLoras, resolveImageLoras } from './image-loras.js';
export { TrainingCourses } from './courses.js';

/** A teacher call through the server's own LLM gateway, as the caller (queued and accounted like a chat request). */
export function gatewayTeacher(ctx: AppContext, principal: Principal, model: string): TeacherCall {
  return async (messages, options) => {
    const admission = ctx.llm.admit(principal, model, 'batch');
    const result = await ctx.llm.runJson({
      admission,
      requestId: `req_trn${randomId(17)}`,
      route: '/v1/training/datasets/synthesize',
      kind: 'chat',
      body: { model: admission.model.id, messages, max_tokens: options.maxTokens, temperature: options.temperature, chat_template_kwargs: { enable_thinking: false } },
      clientIp: null,
      signal: options.signal,
    });
    const content = (result.body as { choices?: { message?: { content?: unknown } }[] }).choices?.[0]?.message?.content;
    return typeof content === 'string' ? content : '';
  };
}

export interface Training {
  datasets: DatasetStore;
  runs: TrainingRuns;
  adapters: TrainingAdapters;
  /** Teaching courses: a teacher model teaches a student chosen skills, round by round. */
  courses: TrainingCourses;
  /** The Dataset Library (browser, downloads, versions, builder, images). */
  library: DatasetLibraryService;
  /** Image LoRAs (FLUX.2 Klein) trained from image datasets (image-loras.ts). */
  imageLoras: ImageLoras;
  start(): Promise<void>;
  stop(): void;
}

/**
 * The Training studio on the server (docs/TRAINING.md): datasets, runs, metrics, exports. Wires its job hooks into the
 * job system (log lines, resuming from checkpoints, finishing imports and exports) and registers its routes.
 */
export function createTraining(ctx: AppContext, jobs: JobService, gen: Generators, pool: PoolScheduler, config: () => GeneratorsConfig): Training {
  const settings = (): TrainingSettings => config().training;
  const datasets = new DatasetStore(ctx, jobs, gen, settings, (principal, model) => gatewayTeacher(ctx, principal, model));
  const registrar = (): ModelRegistrar | null => {
    const library = ctx.modelLibrary;
    if (!library) return null;
    return {
      register: (body, actor) => library.register(body, actor),
      registerAdapter: (body, actor) => library.registerAdapter(body, actor),
      adapterBases: () => library.adapterBases(),
      llmDir: () => join(ctx.paths.models, 'llm'),
    };
  };
  const runs = new TrainingRuns(ctx, jobs, gen, pool, datasets, settings, registrar);
  const adapters = new TrainingAdapters(ctx, jobs, gen, runs, settings);
  const courses = new TrainingCourses(ctx, jobs, datasets, runs);

  // Image LoRA runs are jobs of kind train too (on the image worker): their events go to their own service.
  let imageLoras: ImageLoras | null = null;
  jobs.workerHooks.set('train', (record, event) => (record.params.meta.image_lora === true ? imageLoras?.onWorkerEvent(record, event) : runs.onWorkerEvent(record, event)));
  jobs.resumers.set('train', (record) => runs.resumeSpec(record));
  const settle = (record: JobRecord): void => {
    const work = async (): Promise<void> => {
      if (typeof record.params.meta.dataset_id === 'string') await datasets.onJobDone(record);
      else if (record.params.meta.export === true) await runs.finishExport(record);
      else if (record.params.meta.origin === 'import' || record.params.meta.origin === 'mix') adapters.onDone(record);
      else if (record.params.meta.run === true) runs.onRunDone(record);
    };
    work().catch((error: unknown) => ctx.log.warn({ job: record.id, error: errorMessage(error) }, 'could not finish a training job'));
  };
  jobs.on('event', (id, event) => {
    if (event.type !== 'done' || event.job.kind !== 'train') return;
    const record = jobs.get(id);
    if (record) settle(record);
  });
  ctx.routes.addAll(trainingRoutes({ datasets, runs, adapters, courses, jobs, settings }));
  const library = createDatasetLibrary(ctx, datasets, pool, settings, ctx.datasetHubHooks ?? {});
  imageLoras = new ImageLoras({ ctx, jobs, pool, datasets, images: () => library.images, teacherFor: (principal, model) => gatewayTeacher(ctx, principal, model) });
  ctx.routes.addAll(imageLoraRoutes(imageLoras));

  return {
    datasets,
    runs,
    adapters,
    courses,
    library,
    imageLoras,
    async start() {
      courses.load();
      // What finished while the server was down: imports, exports, and runs whose export never started.
      await datasets.recover();
      library.start();
      const done = ctx.db.all<{ id: string }>("SELECT id FROM jobs WHERE kind = 'train' AND state IN ('succeeded','failed','cancelled') AND (json_extract(params, '$.meta.export') = 1 AND json_extract(params, '$.meta.finalized') IS NULL OR json_extract(params, '$.meta.run') = 1 AND json_extract(params, '$.public.export') IS NOT NULL AND json_extract(params, '$.meta.auto_export') IS NULL OR json_extract(params, '$.meta.origin') IN ('import','mix') AND json_extract(params, '$.meta.adapter_done') IS NULL)");
      for (const row of done) {
        const record = jobs.get(row.id);
        if (record) settle(record);
      }
    },
    stop() {
      courses.stop();
      datasets.stop();
      library.stop();
    },
  };
}
