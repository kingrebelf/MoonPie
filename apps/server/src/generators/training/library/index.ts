import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isAdmin, type Principal } from '../../../auth/principal.js';
import type { AppContext } from '../../../context.js';
import type { PoolScheduler } from '../../../pool/scheduler.js';
import { randomId } from '../../../util/crypto.js';
import type { DatasetRow, DatasetStore, TrainingSettings } from '../datasets.js';
import { DatasetBrowser } from './browser.js';
import { DatasetDownloads } from './downloads.js';
import { DatasetHub, type DatasetHubHooks } from './hub.js';
import { DatasetImages, type VisionCall } from './images.js';
import { DatasetLibrary } from './library.js';
import { libraryRoutes } from './routes.js';
import { Throttle } from './throttle.js';
import { PythonDatasetTools, type DatasetTools } from './tools.js';

export { DatasetHub, type DatasetHubHooks } from './hub.js';
export type { DatasetTools } from './tools.js';

/** The repository root (for `workers/train/dataset_tools.py`). */
const REPO = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..', '..', '..', '..');

/** A vision call through the server's own LLM gateway, as the caller (queued and accounted like a chat request). */
export function gatewayVision(ctx: AppContext): VisionCall {
  return async (principal: Principal, model: string, image: Buffer, mime: string, prompt: string, signal: AbortSignal) => {
    const admission = ctx.llm.admit(principal, model, 'batch');
    const result = await ctx.llm.runJson({
      admission,
      requestId: `req_cap${randomId(17)}`,
      route: '/v1/training/datasets/caption',
      kind: 'chat',
      body: {
        model: admission.model.id,
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:${mime};base64,${image.toString('base64')}` } }, { type: 'text', text: prompt }] }],
        max_tokens: 700,
        temperature: 0.2,
        chat_template_kwargs: { enable_thinking: false },
      },
      clientIp: null,
      signal,
    });
    const content = (result.body as { choices?: { message?: { content?: unknown } }[] }).choices?.[0]?.message?.content;
    return typeof content === 'string' ? content : '';
  };
}

export interface DatasetLibraryService {
  hub: DatasetHub;
  browser: DatasetBrowser;
  library: DatasetLibrary;
  images: DatasetImages;
  downloads: DatasetDownloads;
  throttle: Throttle;
  /** Replaceable in tests. */
  tools: DatasetTools;
  settings: () => TrainingSettings;
  logos: () => { get(name: string): Promise<{ type: string; data: Buffer; stale: boolean } | null> } | null;
  start(): void;
  stop(): void;
}

/**
 * The Dataset Library (docs/TRAINING.md#dataset-library) on top of the studio's dataset store: the Hub browser,
 * throttled downloads, versions and tools, the hand builder, image datasets. Registers its routes.
 */
export function createDatasetLibrary(ctx: AppContext, store: DatasetStore, pool: PoolScheduler, settings: () => TrainingSettings, hooks: DatasetHubHooks = {}): DatasetLibraryService {
  const hub = new DatasetHub(() => ctx.config.settings.models, ctx.paths.secrets, hooks);
  const limits = (): { connections: number; bytesPerS: number } => ({ connections: settings().download_connections, bytesPerS: Math.round(settings().download_max_mb_s * 1_000_000) });
  const throttle = new Throttle(limits);
  const service = {} as DatasetLibraryService;
  service.tools = new PythonDatasetTools(() => {
    const def = pool.worker(settings().model);
    return def ? { cmd: def.cmd, env: def.env, repo: REPO } : null;
  });
  const tools = (): DatasetTools => service.tools;
  const library = new DatasetLibrary(ctx, store, tools);
  // The owner's Hugging Face token opens private and gated datasets: by default for admins only.
  const browser = new DatasetBrowser(ctx, store, hub, (principal) => settings().hub_token_for === 'all' || isAdmin(principal));
  const images = new DatasetImages(ctx, store, library, tools, gatewayVision(ctx));
  const downloads = new DatasetDownloads(ctx, store, library, browser, images, throttle, tools, limits);
  library.downloadOf = (row) => downloads.progress(row);
  library.imagesOf = (id) => images.count(id);
  library.imageSnapshot = (id, dir) => images.snapshotRows(id, dir);
  library.imageRestore = (id, dir) => images.restoreRows(id, dir);
  library.imageExport = (row, request, out, signal, progress) => images.render(row, request, out, signal, progress);
  store.library = {
    fields: (row: DatasetRow) => library.fields(row),
    beforeRemove: (row: DatasetRow) => {
      downloads.stopFor(row.id);
      library.tasks.get(row.id)?.abort.abort();
      library.tasks.delete(row.id);
    },
    cancel: async (row: DatasetRow) => {
      if (downloads.pause(row)) {
        for (let i = 0; i < 100 && store.row(row.id)?.state === 'downloading'; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
        return true;
      }
      const task = library.tasks.get(row.id);
      if (task) {
        task.abort.abort();
        return true;
      }
      return false;
    },
  };
  Object.assign(service, {
    hub, browser, library, images, downloads, throttle, settings,
    logos: () => ctx.modelLibrary?.logos ?? null,
    start: () => downloads.recover(),
    stop: () => {
      downloads.stop();
      for (const task of library.tasks.values()) task.abort.abort();
    },
  });
  ctx.routes.addAll(libraryRoutes(service));
  return service;
}
