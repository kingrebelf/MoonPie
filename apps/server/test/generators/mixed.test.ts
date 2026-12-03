import { describe, expect, it } from 'vitest';
import { CHAT, waitFor } from '../helpers.js';
import { FAKE_LLAMA, machineModels, png, startGenServer, waitJob } from './helpers.js';

const b64 = (bytes: Buffer): string => bytes.toString('base64');

describe('concurrent mixed load on a simulated 4-GPU machine', () => {
  it('40 LLM requests + 6 images + 2 3D + 2 videos + 4 sounds: GPUs switch from task to task and everything completes, fairly', async () => {
    const server = await startGenServer({
      models: machineModels({ '3d': { max_replicas: 1 } }),
      llm: { llm: [{ id: 'main', type: 'llama-server', binary: FAKE_LLAMA, gguf: '/models/main.gguf', parallel: 4, ctx_per_slot: 4096, home: [0], vram_mb: 30000, min_replicas: 1, max_replicas: 3 }], default_llm: 'main' },
      pool: { externals: [{ id: 'openjev', gpu: 3, vram_mb: 4600 }], scale_in_idle_s: 1, scale_out_wait_s: 0.2, min_residency_s: 0.5, max_service_s: 3, llm: { main: { eligible: [0, 1, 2] } } },
      settings: { llm: { autostart: true, port_base: 7780 } },
    });
    try {
      const heavy = server.createKey({ name: 'heavy', scopes: ['llm', 'images', '3d', 'sound', 'video'] });
      const light = server.createKey({ name: 'light', scopes: ['llm', 'images'] });
      await waitFor(() => server.app.ctx.replicas.listReplicas().some((replica) => replica.state === 'ready'), 8000, 'the LLM');

      // Sample the pool while the load runs: VRAM must never be over-committed, on any GPU, at any moment.
      const overcommitted: string[] = [];
      let peakLlmReplicas = 0;
      const sampler = setInterval(() => {
        const snapshot = server.pool.scheduler.snapshot();
        for (const gpu of snapshot.gpus) {
          // A replica whose load still waits for its evictions holds nothing yet (`holding: false`).
          const holding = (gpu.reservations ?? []).filter((entry) => entry.holding !== false);
          const used = holding.reduce((sum, entry) => sum + entry.vram_mb, 0);
          if (used > gpu.vram_total_mb) overcommitted.push(`GPU ${gpu.index}: ${holding.map((entry) => `${entry.replica}=${entry.vram_mb}`).join(' + ')}`);
        }
        peakLlmReplicas = Math.max(peakLlmReplicas, snapshot.llm_replicas.filter((replica) => replica.state === 'ready').length);
      }, 25);

      const started = Date.now();
      const chat = (key: string, index: number): Promise<{ status: number; ms: number }> =>
        server.call('/v1/chat/completions', { key, body: { ...CHAT, model: 'main', max_tokens: 20, fake_delay_ms: 30, messages: [{ role: 'user', content: `request ${index}` }] } }).then((response) => ({ status: response.status, ms: Date.now() - started }));
      // The heavy key floods first; the light key's requests arrive a moment later and must not wait behind all of it.
      const llmHeavy = Array.from({ length: 32 }, (_, index) => chat(heavy.key, index));
      const create = async (path: string, body: Record<string, unknown>, key = heavy.key): Promise<string> => {
        const response = await server.call(path, { key, body });
        expect(response.status, response.text).toBe(202);
        return response.json.id as string;
      };
      const jobs: { kind: string; key: string; id: string }[] = [];
      for (let index = 0; index < 5; index += 1) jobs.push({ kind: 'image', key: heavy.key, id: await create('/v1/images/generations', { prompt: `image ${index}` }) });
      for (let index = 0; index < 2; index += 1) jobs.push({ kind: '3d', key: heavy.key, id: await create('/v1/assets', { image_base64: b64(png()) }) });
      for (let index = 0; index < 2; index += 1) jobs.push({ kind: 'video', key: heavy.key, id: await create('/v1/videos', { prompt: `video ${index}`, seconds: 2 }) });
      for (let index = 0; index < 4; index += 1) jobs.push({ kind: 'sound', key: heavy.key, id: await create('/v1/sounds', { prompt: `sound ${index}`, engine: index % 2 ? 'sa3' : 'moss' }) });
      const llmLight = Array.from({ length: 8 }, (_, index) => chat(light.key, 100 + index));
      jobs.push({ kind: 'image', key: light.key, id: await create('/v1/images/generations', { prompt: 'the light key image' }, light.key) });

      const [heavyDone, lightDone, finished] = await Promise.all([Promise.all(llmHeavy), Promise.all(llmLight), Promise.all(jobs.map((job) => waitJob(server, job.key, job.id, { timeoutMs: 60000 })))]);
      const total = Date.now() - started;
      clearInterval(sampler);

      // Everything completed.
      expect([...heavyDone, ...lightDone].map((entry) => entry.status)).toEqual(Array(40).fill(200));
      expect(finished.map((job) => job.state)).toEqual(Array(14).fill('succeeded'));
      expect(finished.every((job) => job.attempts === 1)).toBe(true);
      expect(overcommitted).toEqual([]);

      // The GPUs switched from task to task: every model was loaded, some were evicted, the video ran, the LLM grew.
      const switches = server.pool.scheduler.switches(500).reverse();
      const t0 = switches[0]!.time;
      const timeline = switches.map((entry) => `${(entry.time - t0).toFixed(2).padStart(6)}s  ${entry.action.padEnd(6)} ${entry.model.padEnd(9)} GPU ${String(entry.detail?.gpus ?? entry.gpu).padEnd(4)} ${entry.ok ? 'ok ' : 'FAIL'} ${String(Math.round(entry.duration_ms ?? 0)).padStart(5)} ms  ${entry.cause}`);
      console.log(`mixed load: ${total} ms, ${switches.length} switches\n${timeline.join('\n')}`);
      const loaded = new Set(switches.filter((entry) => entry.action === 'load' && entry.ok).map((entry) => entry.model));
      expect([...loaded].sort()).toEqual(['3d', 'image', 'main', 'sound', 'sound-sa3', 'video']);
      expect(switches.every((entry) => entry.ok)).toBe(true);
      expect(switches.filter((entry) => entry.action === 'evict').length).toBeGreaterThanOrEqual(1);
      expect(peakLlmReplicas).toBeGreaterThanOrEqual(2);
      const videoLoad = switches.find((entry) => entry.model === 'video' && entry.action === 'load')!;
      expect([[2, 1], [2], [1]]).toContainEqual(videoLoad.detail!.gpus);
      // The external reservation was never touched, and GPU 0 never left the LLM.
      expect(switches.some((entry) => entry.model === 'openjev')).toBe(false);
      expect(switches.filter((entry) => entry.gpu === 0 && entry.model !== 'main')).toEqual([]);

      // Fairness between keys (weighted fair queueing): the light key's 8 requests arrived behind 32 of the heavy
      // key's, yet finish well before the heavy key's last ones; its image is not served last either.
      const sorted = (values: number[]): number[] => [...values].sort((a, b) => a - b);
      const lightLast = sorted(lightDone.map((entry) => entry.ms)).at(-1)!;
      const heavyLast = sorted(heavyDone.map((entry) => entry.ms)).at(-1)!;
      expect(lightLast).toBeLessThan(heavyLast);
      const median = (values: number[]): number => sorted(values)[Math.floor(values.length / 2)]!;
      expect(median(lightDone.map((entry) => entry.ms))).toBeLessThan(median(heavyDone.map((entry) => entry.ms)) * 1.25);
      const imageJobs = finished.filter((job) => job.kind === 'image').sort((a, b) => a.started_at - b.started_at);
      expect(imageJobs.findIndex((job) => job.params.prompt === 'the light key image')).toBeLessThan(imageJobs.length - 1);

      // Fairness between kinds: no kind had to wait for all the others. Every kind's first job started in the first
      // part of the run, and the longest any job waited is bounded.
      const wait = (job: Record<string, any>): number => job.started_at - job.created_at; // eslint-disable-line @typescript-eslint/no-explicit-any
      const firstStart: Record<string, number> = {};
      for (const job of finished) firstStart[job.kind] = Math.min(firstStart[job.kind] ?? Infinity, job.started_at - started / 1000);
      console.log(`first start per kind (s): ${JSON.stringify(Object.fromEntries(Object.entries(firstStart).map(([kind, value]) => [kind, Number(value.toFixed(2))])))}; longest wait ${Math.max(...finished.map(wait)).toFixed(2)} s; LLM last answer ${heavyLast} ms; peak LLM replicas ${peakLlmReplicas}`);
      for (const [kind, value] of Object.entries(firstStart)) expect(value, `${kind} first started at ${value.toFixed(2)} s of ${(total / 1000).toFixed(2)} s`).toBeLessThan((total / 1000) * 0.75);
      expect(Math.max(...finished.map(wait))).toBeLessThan(total / 1000);
      // Usage was recorded for every job and every request.
      const usage = server.app.ctx.db.all<{ kind: string; n: number }>('SELECT kind, COUNT(*) AS n FROM usage_events GROUP BY kind ORDER BY kind');
      expect(usage).toEqual([{ kind: '3d', n: 2 }, { kind: 'image', n: 6 }, { kind: 'llm', n: 40 }, { kind: 'sound', n: 4 }, { kind: 'video', n: 2 }]);
    } finally {
      await server.close();
    }
  }, 120000);
});
