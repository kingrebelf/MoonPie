import { castExtension, type CastExtension } from '../../src/cast/index.js';
import { showrunnerExtension, type ShowrunnerExtension } from '../../src/showrunner/index.js';
import { startFakeLlama, type FakeLlama } from '../fake-llama.mjs';
import { fakeModel, machineModels, startGenServer, type GenServer, type GenServerOptions } from '../generators/helpers.js';

export interface WorkflowServer extends GenServer {
  cast: () => CastExtension;
  films: () => ShowrunnerExtension;
  llm: FakeLlama;
  closeAll(): Promise<void>;
}

/**
 * The models a film needs, all played by the GPU-free fake worker writing small real files (a PNG, a 3 second WAV, a
 * short MP4), so ffmpeg can read and assemble them.
 */
export function filmModels(overrides: Record<string, Record<string, unknown>> = {}, without: string[] = []): Record<string, unknown> {
  const models = machineModels({
    image: fakeModel({ kind: 'image', home: [2], eligible: [2, 1, 3, 0], vram_mb: 22500, files: [{ name: 'image.png', bytes: 4096 }], duration_s: 0.1, args: ['--valid-media'] }),
    voice: fakeModel({ kind: 'voice', eligible: [1, 2, 3], vram_mb: 8000, files: [{ name: 'speech.wav', bytes: 3000 }], duration_s: 0.1, args: ['--valid-media'], extra: { idle_ttl_s: 30 } }),
    video: fakeModel({ kind: 'video', eligible: [2, 1], vram_mb: 30000, files: [{ name: 'video.mp4', bytes: 65536 }, { name: 'poster.jpg' }, { name: 'last.png' }], duration_s: 0.2, args: ['--valid-media'], extra: { gpus_per_replica: 2, pairs: [[2, 1]], solo_after_s: 3, idle_ttl_s: 30, max_replicas: 1 } }),
    sound: fakeModel({ kind: 'sound', home: [3], eligible: [3, 0], vram_mb: 15500, files: [{ name: 'audio.wav', bytes: 9600 }], duration_s: 0.1, args: ['--valid-media'] }),
    'music-ace': fakeModel({ kind: 'music', eligible: [3, 0], vram_mb: 20000, files: [{ name: 'audio.wav', bytes: 9600 }], duration_s: 0.1, args: ['--valid-media'] }),
    ...overrides,
  }) as Record<string, unknown>;
  for (const id of without) delete models[id];
  return models;
}

/** A generator test server with the Cast and Showrunner extensions and a fake language model named `brain`. */
export async function startWorkflowServer(options: GenServerOptions = {}): Promise<WorkflowServer> {
  const llm = await startFakeLlama({ slots: 2, delayMs: 0 });
  let cast: CastExtension | null = null;
  let films: ShowrunnerExtension | null = null;
  const server = (await startGenServer({
    models: filmModels(),
    llm: { llm: [{ id: 'brain', type: 'external', url: llm.url, slots: 2, upstream_model: 'fake-model' }], default_llm: 'brain' },
    ...options,
    extensions: (generators) => {
      cast = castExtension({ generators });
      films = showrunnerExtension({ generators, cast });
      return [cast, films];
    },
  })) as WorkflowServer;
  server.cast = () => cast as CastExtension;
  server.films = () => films as ShowrunnerExtension;
  server.llm = llm;
  server.closeAll = async () => {
    await server.close();
    await llm.close();
  };
  return server;
}

export async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 30_000, what = 'condition'): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(value).slice(0, 1500)}`);
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
}
