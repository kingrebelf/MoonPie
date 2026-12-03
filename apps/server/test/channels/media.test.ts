import { existsSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGenerators, type GeneratorsExtension } from '../../src/generators/index.js';
import { FakeGpuProbe, createPool } from '../../src/pool/index.js';
import { startFakeLlm, type FakeLlm } from '../agents/helpers.js';
import { WORKER_PYTHON, fakeModel } from '../generators/helpers.js';
import { FakeTelegram } from './fakes.js';
import { responder, route, startChannelServer, type ChannelServer, type Scripts } from './helpers.js';

const BEN = 5101;

/** Voice notes through the voice worker's `stt`, and the media shortcuts, on the fake worker (workers/.venv). */
describe.skipIf(!existsSync(WORKER_PYTHON))('channels: media and voice notes', () => {
  let llm: FakeLlm;
  let tg: FakeTelegram;
  let server: ChannelServer;
  let generators: GeneratorsExtension;
  const scripts: Scripts = { router: [route({ action: 'continue' })], agent: [{ content: 'Four.' }] };

  beforeAll(async () => {
    llm = await startFakeLlm();
    llm.responder = (request) => responder(scripts)(request);
    tg = await new FakeTelegram('555000111:AAMediaTokenForTestsOnly_zyxwvutsrqpo').start();
    const probe = new FakeGpuProbe([{ index: 0, totalMb: 32768, name: 'Fake V100' }, { index: 1, totalMb: 32768, name: 'Fake V100' }]);
    probe.hostRamMb = 200000;
    const pool = createPool({ probe });
    generators = createGenerators(pool.scheduler);
    server = await startChannelServer({
      llmUrl: llm.url,
      before: [pool.extension, generators],
      schedulerPolicy: pool.scheduler,
      extension: { generators },
      config: {
        pool: {
          gpus: [{ index: 0, vram_mb: 32768 }, { index: 1, vram_mb: 32768 }],
          tick_ms: 100, probe_ttl_ms: 0, min_residency_s: 0, wait_free_s: 5, worker_port_base: 9560,
          load_retry: { max_failures: 3, backoff_s: 0.2, avoid_gpu_s: 1, unhealthy_retry_s: 0 },
          models: {
            image: fakeModel({ kind: 'image', home: [0], eligible: [0, 1], vram_mb: 8000, files: [{ name: 'image.png', bytes: 4096 }] }),
            sound: fakeModel({ kind: 'sound', home: [1], eligible: [1, 0], vram_mb: 4000, files: [{ name: 'audio.wav', bytes: 4096 }], duration_s: 0.1 }),
            voice: fakeModel({ kind: 'voice', eligible: [1, 0], vram_mb: 4000, files: [{ name: 'speech.mp3', bytes: 3000 }], duration_s: 0.1, extra: { idle_ttl_s: 30 } }),
          },
        },
      } as never,
    });
    const created = await server.owned('/api/channels/connectors', { platform: 'telegram', name: 'Media', token: tg.token, options: { api_base: tg.url } });
    expect(created.status).toBe(201);
    const code = await server.owned('/api/channels/link-codes', { scopes: ['agents', 'projects', 'llm', 'images', 'sound', 'voice'] });
    const since = tg.calls.length;
    tg.message(BEN, `/link ${code.json.code as string}`);
    await tg.waitText('Linked', since);
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    await tg?.close();
    await llm?.close();
  });

  it('turns a voice note into text with the voice worker and sends it to the agent', async () => {
    const note = Buffer.concat([Buffer.from('FAKE-STT:{"text":"what is two plus two"}'), Buffer.from([0]), Buffer.from('opus bytes')]);
    tg.addFile('voice-1', note);
    scripts.router = [route({ action: 'new', title: 'Maths' })];
    const requests = llm.requests.length;
    const since = tg.calls.length;
    tg.message(BEN, '', { voice: { file_id: 'voice-1', mime_type: 'audio/ogg', duration: 2, file_size: note.length } });
    await tg.waitText('what is two plus two', since, 60_000);
    await tg.waitText('Four.', since, 60_000);
    expect(llm.requests.slice(requests).some((request) => request.lastUser.includes('what is two plus two'))).toBe(true);
  }, 90_000);

  it('/image makes a picture and sends it as a photo', async () => {
    const since = tg.calls.length;
    tg.message(BEN, '/image a red fox in the snow');
    const photo = await tg.waitFor((call) => call.method === 'sendPhoto' && tg.calls.indexOf(call) >= since, 'a photo', 60_000);
    expect(photo.files.photo?.data.length).toBeGreaterThan(1000);
    expect(String(photo.body.caption)).toContain('red fox');
  }, 90_000);

  it('/say speaks text as audio', async () => {
    const since = tg.calls.length;
    tg.message(BEN, '/say Good morning!');
    const audio = await tg.waitFor((call) => call.method === 'sendAudio' && tg.calls.indexOf(call) >= since, 'audio', 60_000);
    expect(audio.files.audio?.name).toMatch(/\.mp3$/);
  }, 90_000);

  it('the router can answer a one-off media request directly', async () => {
    scripts.router = [route({ action: 'oneoff', kind: 'image', prompt: 'a lighthouse at dusk' })];
    const since = tg.calls.length;
    tg.message(BEN, 'make me a picture of a lighthouse at dusk');
    const photo = await tg.waitFor((call) => call.method === 'sendPhoto' && tg.calls.indexOf(call) >= since, 'a photo', 60_000);
    expect(String(photo.body.caption)).toContain('lighthouse');
  }, 90_000);

  it('refuses a shortcut the identity has no scope for', async () => {
    const since = tg.calls.length;
    tg.message(BEN, '/video a cat');
    await tg.waitText('no "video" scope', since);
  });
});
