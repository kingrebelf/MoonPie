import { existsSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseCommand } from '../../src/channels/commands.js';
import { createGenerators } from '../../src/generators/index.js';
import { moonlightExtension, type MoonlightExtension } from '../../src/moonlight/index.js';
import { FakeGpuProbe, createPool } from '../../src/pool/index.js';
import { recipesExtension, type RecipesExtension } from '../../src/recipes/index.js';
import { startFakeLlm, type FakeLlm } from '../agents/helpers.js';
import { WORKER_PYTHON, fakeModel } from '../generators/helpers.js';
import { FakeTelegram } from './fakes.js';
import { responder, route, startChannelServer, type ChannelServer, type Scripts } from './helpers.js';

const BEN = 5201;

/** `/bake` (run a recipe) and `/wish` (Moonlight Shift) from a linked chat, on the fake worker. */
describe.skipIf(!existsSync(WORKER_PYTHON))('channels: /bake and /wish', () => {
  let llm: FakeLlm;
  let tg: FakeTelegram;
  let server: ChannelServer;
  let recipes: RecipesExtension;
  let moonlight: MoonlightExtension;
  const scripts: Scripts = { router: [route({ action: 'continue' })], agent: [{ content: 'ok' }] };

  beforeAll(async () => {
    llm = await startFakeLlm();
    llm.responder = (request) => responder(scripts)(request);
    tg = await new FakeTelegram('555000222:AABakeTokenForTestsOnly_zyxwvutsrqponm').start();
    const probe = new FakeGpuProbe([{ index: 0, totalMb: 32768, name: 'Fake V100' }, { index: 1, totalMb: 32768, name: 'Fake V100' }]);
    probe.hostRamMb = 200000;
    const pool = createPool({ probe });
    const generators = createGenerators(pool.scheduler);
    recipes = recipesExtension({ generators });
    moonlight = moonlightExtension({ generators, test: { tickMs: 0 } });
    server = await startChannelServer({
      llmUrl: llm.url,
      before: [pool.extension, generators, recipes, moonlight],
      schedulerPolicy: pool.scheduler,
      extension: { generators },
      config: {
        pool: {
          gpus: [{ index: 0, vram_mb: 32768 }, { index: 1, vram_mb: 32768 }],
          tick_ms: 100, probe_ttl_ms: 0, min_residency_s: 0, wait_free_s: 5, worker_port_base: 9590,
          load_retry: { max_failures: 3, backoff_s: 0.2, avoid_gpu_s: 1, unhealthy_retry_s: 0 },
          models: {
            image: fakeModel({ kind: 'image', home: [0], eligible: [0, 1], vram_mb: 8000, files: [{ name: 'image.png', bytes: 4096 }] }),
            sound: fakeModel({ kind: 'sound', home: [1], eligible: [1, 0], vram_mb: 4000, files: [{ name: 'audio.wav', bytes: 4096 }], duration_s: 0.1 }),
          },
        },
      } as never,
    });
    const created = await server.owned('/api/channels/connectors', { platform: 'telegram', name: 'Bake', token: tg.token, options: { api_base: tg.url } });
    expect(created.status).toBe(201);
    const code = await server.owned('/api/channels/link-codes', { scopes: ['agents', 'projects', 'llm', 'images', 'sound'] });
    const since = tg.calls.length;
    tg.message(BEN, `/link ${code.json.code as string}`);
    await tg.waitText('Linked', since);
    const saved = await server.owned('/v1/recipes', { recipe: { name: 'Sticker and sting', blanks: [{ name: 'input', label: 'The sticker', example: 'a smiling croissant' }], steps: [{ id: 'paint', kind: 'image', title: 'Paint', settings: { prompt: '{{input}}, sticker style' } }, { id: 'sting', kind: 'sound', title: 'Sound', settings: { prompt: 'a short happy sting for {{input}}' } }] } });
    expect(saved.status, saved.text).toBe(201);
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    await tg?.close();
    await llm?.close();
  });

  it('knows the commands', () => {
    expect(parseCommand('/bake sticker a fox')).toEqual({ name: 'bake', args: 'sticker a fox' });
    expect(parseCommand('/wish 20 logo ideas')).toEqual({ name: 'wish', args: '20 logo ideas' });
  });

  it('/bake lists the recipes, then runs one and posts what it made', async () => {
    let since = tg.calls.length;
    tg.message(BEN, '/bake');
    const list = await tg.waitText('sticker-and-sting', since);
    expect(String(list.body.text)).toContain('The sticker');

    since = tg.calls.length;
    tg.message(BEN, '/bake sticker a red fox in the snow');
    await tg.waitText('Baking Sticker and sting: Paint → Sound', since);
    await tg.waitText('is ready', since, 60_000);
    const photo = await tg.waitFor((call) => call.method === 'sendPhoto' && tg.calls.indexOf(call) >= since, 'the picture', 60_000);
    expect(photo.files.photo?.data.length).toBeGreaterThan(1000);
    await tg.waitFor((call) => call.method === 'sendAudio' && tg.calls.indexOf(call) >= since, 'the sound', 60_000);
    const run = server.app.ctx.db.get('SELECT trigger, state, inputs FROM recipe_runs ORDER BY created_at DESC LIMIT 1') as { trigger: string; state: string; inputs: string };
    expect(run).toMatchObject({ trigger: 'channel', state: 'succeeded' });
    expect(JSON.parse(run.inputs)).toEqual({ input: 'a red fox in the snow' });

    since = tg.calls.length;
    tg.message(BEN, '/bake nothing-like-this a fox');
    await tg.waitText('No recipe called "nothing-like-this"', since);
  }, 120_000);

  it('/wish leaves a wish for tonight and shows the list', async () => {
    let since = tg.calls.length;
    tg.message(BEN, '/wish');
    await tg.waitText('The wish list is empty', since);
    since = tg.calls.length;
    tg.message(BEN, '/wish 20 logo ideas for the bakery');
    const answer = await tg.waitText("On tonight's list: 20 logo ideas for the bakery", since);
    expect(String(answer.body.text)).toMatch(/20 jobs\)\. The shift runs 01:00 to 06:00/);
    const row = server.app.ctx.db.get("SELECT source, state FROM moonlight_wishes WHERE text = '20 logo ideas for the bakery'");
    expect(row).toMatchObject({ source: 'chat', state: 'waiting' });
    since = tg.calls.length;
    tg.message(BEN, '/wish');
    await tg.waitText("Tonight's wish list", since);
    expect(moonlight.service).not.toBeNull();
    expect(recipes.service).not.toBeNull();
  }, 60_000);
});
