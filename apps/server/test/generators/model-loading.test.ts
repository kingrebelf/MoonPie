import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeModel, machineModels, startGenServer, type GenServer } from './helpers.js';

/**
 * A cold model on a synchronous route: `/v1/audio/speech` waits at most `settings.queue.loading_answer_s` for the
 * model to load (Cloudflare cuts a request at 100 s), answers 503 `model_loading` with Retry-After, keeps the job, and
 * serves the client's retry from that same job.
 */
describe('synchronous speech while the voice model loads', () => {
  let server: GenServer;
  let key: string;

  beforeAll(async () => {
    server = await startGenServer({
      models: machineModels({
        voice: fakeModel({ kind: 'voice', eligible: [1], vram_mb: 8000, files: [{ name: 'speech.mp3', bytes: 3000 }], duration_s: 0.1, args: ['--valid-media', '--load-seconds', '3'] }),
      }),
      settings: { queue: { loading_answer_s: 1 } },
    });
    key = server.createKey({ name: 'speaker', scopes: ['voice'] }).key;
  }, 60_000);
  afterAll(async () => {
    await server?.close();
  });

  it('answers 503 model_loading, then serves the retry from the same job', async () => {
    const body = { input: 'Hello there.', voice: 'af_heart', response_format: 'mp3' };
    const first = await server.call('/v1/audio/speech', { key, body });
    expect(first.status, first.text).toBe(503);
    expect(first.json.error).toMatchObject({ code: 'model_loading' });
    expect(first.json.error.message).toMatch(/^model loading, ~\d+ s/);
    expect(first.json.loading).toMatchObject({ model: 'voice' });
    expect(Number(first.headers['retry-after'])).toBeGreaterThanOrEqual(2);

    let answer = first;
    for (let attempt = 0; attempt < 20 && answer.status === 503; attempt += 1) answer = await server.call('/v1/audio/speech', { key, body });
    expect(answer.status, answer.text).toBe(200);
    expect(answer.headers['content-type']).toContain('audio/mpeg');
    // Every try waited on the one job the first request started.
    const jobs = server.app.ctx.db.all<{ id: string }>("SELECT id FROM jobs WHERE kind = 'voice'");
    expect(jobs.map((job) => job.id)).toEqual([answer.headers['x-moonpie-job']]);
  }, 60_000);
});
