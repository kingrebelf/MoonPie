import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeModel, machineModels, png, startGenServer, waitJob, type GenServer } from './helpers.js';

const b64 = (bytes: Buffer): string => bytes.toString('base64');

describe('image engines: FLUX.2 Klein by default, Z-Image-Turbo when asked', () => {
  let server: GenServer;
  let key: string;
  beforeAll(async () => {
    server = await startGenServer({
      models: machineModels({ 'image-zimage': fakeModel({ kind: 'image', home: [1], eligible: [1, 2, 0, 3], vram_mb: 25000, files: [{ name: 'image.png', bytes: 4096 }] }) }),
    });
    key = server.createKey({ name: 'main' }).key;
  });
  afterAll(async () => {
    await server.close();
  });

  it('runs Klein when no engine is named, and keeps the old request and response shape', async () => {
    const created = await server.call('/v1/images/generations', { key, body: { prompt: 'a moon pie', seed: 3 } });
    expect(created.status, created.text).toBe(202);
    expect(created.json).toMatchObject({ kind: 'image', model: 'image', params: { steps: 4, seed: 3 } });
    expect(created.json.params.engine).toBeUndefined();
    await waitJob(server, key, created.json.id);
  });

  it('runs Z-Image-Turbo on its own model with its own default steps', async () => {
    const created = await server.call('/v1/images/generations', { key, body: { prompt: 'a chalkboard menu', engine: 'zimage', variations: 2 } });
    expect(created.status, created.text).toBe(202);
    expect(created.json).toMatchObject({ kind: 'image', model: 'image-zimage', params: { engine: 'zimage', steps: 8 } });
    const done = await waitJob(server, key, created.json.id);
    expect(done.state).toBe('succeeded');
    const usage = server.app.ctx.db.all<{ model: string }>("SELECT model FROM usage_events WHERE kind = 'image' AND model = 'image-zimage'");
    expect(usage.length).toBeGreaterThanOrEqual(1);
  });

  it('refuses reference pictures and unknown engines for Z-Image-Turbo before making a job', async () => {
    const before = server.app.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM jobs')!.n;
    const refs = await server.call('/v1/images/generations', { key, body: { prompt: 'x', engine: 'zimage', reference_images_base64: [b64(png())] } });
    expect(refs.status).toBe(422);
    expect(refs.json.error.message).toMatch(/Z-Image-Turbo cannot edit pictures/);
    const bad = await server.call('/v1/images/generations', { key, body: { prompt: 'x', engine: 'dalle' } });
    expect(bad.status).toBe(422);
    expect(bad.json.error.message).toMatch(/engine must be klein or zimage/);
    expect(server.app.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM jobs')!.n).toBe(before);
  });

  it('lists both engines in the capabilities', async () => {
    const caps = await server.call('/v1/capabilities', { key, method: 'GET' });
    expect(caps.status, caps.text).toBe(200);
    const image = caps.json.generators.find((entry: { kind: string }) => entry.kind === 'image');
    expect(image.engines.map((engine: { id: string }) => engine.id)).toEqual(['klein', 'zimage']);
    expect(image.engines[1]).toMatchObject({ model: 'image-zimage', limits: { default_steps: 8, max_references: 0 } });
  });
});

describe('image engines: a server without Z-Image-Turbo', () => {
  let server: GenServer;
  let key: string;
  beforeAll(async () => {
    server = await startGenServer();
    key = server.createKey({ name: 'main' }).key;
  });
  afterAll(async () => {
    await server.close();
  });

  it('answers 503 for zimage and lists Klein alone', async () => {
    const created = await server.call('/v1/images/generations', { key, body: { prompt: 'x', engine: 'zimage' } });
    expect(created.status).toBe(503);
    expect(created.json.error.message).toMatch(/Z-Image-Turbo is not available: it is not installed/);
    const caps = await server.call('/v1/capabilities', { key, method: 'GET' });
    const image = caps.json.generators.find((entry: { kind: string }) => entry.kind === 'image');
    expect(image.engines.map((engine: { id: string }) => engine.id)).toEqual(['klein']);
  });
});
