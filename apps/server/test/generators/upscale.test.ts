import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deflateSync } from 'node:zlib';
import { upscaleChoices, upscaleSize } from '@moonpie/shared';
import { fakeModel, machineModels, startGenServer, waitJob, type GenServer } from './helpers.js';

describe('upscale sizes (shared by the server and both Studios)', () => {
  it('caps the long side at 8192 and keeps the proportions', () => {
    expect(upscaleSize(1024, 1024, 8)).toEqual({ width: 8192, height: 8192, scale: 8 });
    expect(upscaleSize(1536, 1024, 8)).toEqual({ width: 8192, height: 5461, scale: 5.333 });
    expect(upscaleSize(0, 1024, 2)).toBeNull();
  });

  it('offers the steps that still make a picture bigger', () => {
    expect(upscaleChoices(1024, 1024).map((c) => c.label)).toEqual(['2x · 2K', '4x · 4K', '8x · 8K']);
    expect(upscaleChoices(1536, 1024).map((c) => [c.scale, c.label, c.hint])).toEqual([[2, '2x · 2.5K+', '3072 × 2048'], [4, '4x · 5K+', '6144 × 4096'], [8, '5.3x · 8K', '8192 × 5461 (the largest)']]);
    expect(upscaleChoices(4096, 4096).map((c) => c.label)).toEqual(['2x · 8K']);
    expect(upscaleChoices(8192, 8192)).toEqual([]);
    expect(upscaleChoices(null, null).map((c) => c.scale)).toEqual([2, 4, 8]);
  });
});

/** A PNG of w x h (grey, RGB) as a data URL; the header is what the size rules read. */
function pngDataUrl(w: number, h: number): string {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer): number => {
    let c = ~0;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8);
    return ~c >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h, 0x80);
  for (let y = 0; y < h; y++) raw[y * (w * 3 + 1)] = 0;
  const bytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
  return `data:image/png;base64,${bytes.toString('base64')}`;
}

describe('POST /v1/images/upscale', () => {
  let server: GenServer;
  let key: string;
  let source: string;
  beforeAll(async () => {
    server = await startGenServer({
      models: machineModels({ 'image-upscale': fakeModel({ kind: 'image', home: [1], eligible: [1, 2, 0, 3], vram_mb: 3000, files: [{ name: 'image.png', bytes: 4096 }] }) }),
    });
    key = server.createKey({ name: 'main' }).key;
    const made = await server.call('/v1/images/generations', { key, body: { prompt: 'a moon pie on a plate', name: 'Moon pie' } });
    expect(made.status, made.text).toBe(202);
    source = made.json.id;
    expect((await waitJob(server, key, source)).state).toBe('succeeded');
  });
  afterAll(async () => {
    await server.close();
  });

  it('makes a new library image on the upscaler, linked to the original', async () => {
    const created = await server.call('/v1/images/upscale', { key, body: { image_id: source, scale: 8 } });
    expect(created.status, created.text).toBe(202);
    const job = created.json.jobs?.[0] ?? created.json;
    expect(job).toMatchObject({ kind: 'image', model: 'image-upscale', parent_id: source, name: 'Moon pie (8x)', params: { scale: 8, width: 8192, height: 8192, source_id: source, prompt: 'a moon pie on a plate' } });
    expect((await waitJob(server, key, job.id)).state).toBe('succeeded');
    const row = server.app.ctx.db.get<{ params: string }>('SELECT params FROM jobs WHERE id = ?', job.id);
    expect(row?.params).toMatch(/"op":"upscale"|"logical_op":"upscale"/);
    // It is in the image library like any picture.
    const library = await server.call('/v1/images?limit=10', { key, method: 'GET' });
    expect(library.status, library.text).toBe(200);
    expect(JSON.stringify(library.json)).toContain(job.id);
  });

  it('refuses a bad scale, an unknown picture and a seed change on a rerun', async () => {
    for (const scale of [1, 9, 'big']) {
      const bad = await server.call('/v1/images/upscale', { key, body: { image_id: source, scale } });
      expect(bad.status, String(scale)).toBe(422);
    }
    expect((await server.call('/v1/images/upscale', { key, body: { image_id: 'img_nope', scale: 2 } })).status).toBe(404);
    expect((await server.call('/v1/images/upscale', { key, body: { scale: 2 } })).status).toBe(422);
    const created = await server.call('/v1/images/upscale', { key, body: { image_id: source, scale: 2 } });
    const id = (created.json.jobs?.[0] ?? created.json).id;
    await waitJob(server, key, id);
    const seed = await server.call(`/v1/jobs/${id}/rerun`, { key, body: { seed: 'random' } });
    expect(seed.status).toBe(422);
    expect(seed.json.error.message).toMatch(/no seed or prompt/);
    const again = await server.call(`/v1/jobs/${id}/rerun`, { key, body: {} });
    expect(again.status, again.text).toBe(202);
  });

  it('upscales an uploaded picture (a workspace file of an agent) with the same size rules', async () => {
    const created = await server.call('/v1/images/upscale', { key, body: { image: pngDataUrl(64, 32), scale: 4, name: 'Wall texture' } });
    expect(created.status, created.text).toBe(202);
    const job = created.json.jobs?.[0] ?? created.json;
    expect(job).toMatchObject({ kind: 'image', model: 'image-upscale', parent_id: null, name: 'Wall texture', params: { scale: 4, width: 256, height: 128 } });
    expect((await waitJob(server, key, job.id)).state).toBe('succeeded');
    const big = await server.call('/v1/images/upscale', { key, body: { image: pngDataUrl(4100, 2), scale: 2 } });
    expect(big.status, big.text).toBe(422);
    expect(big.json.error.message).toMatch(/up to 4096 px/);
    const notPicture = await server.call('/v1/images/upscale', { key, body: { image: `data:text/plain;base64,${Buffer.from('hello').toString('base64')}`, scale: 2 } });
    expect(notPicture.status).toBe(422);
  });

  it('is listed in the capabilities as its own kind', async () => {
    const caps = await server.call('/v1/capabilities', { key, method: 'GET' });
    const entry = caps.json.generators.find((g: { kind: string }) => g.kind === 'upscale');
    expect(entry).toMatchObject({ scope: 'images', model: 'image-upscale', limits: { max_side: 8192, max_source_side: 4096 } });
  });
});

describe('POST /v1/images/upscale on a server without the upscaler', () => {
  let server: GenServer;
  let key: string;
  beforeAll(async () => {
    server = await startGenServer();
    key = server.createKey({ name: 'main' }).key;
  });
  afterAll(async () => {
    await server.close();
  });

  it('answers 503 and lists no upscale capability', async () => {
    const made = await server.call('/v1/images/generations', { key, body: { prompt: 'x' } });
    await waitJob(server, key, made.json.id);
    const created = await server.call('/v1/images/upscale', { key, body: { image_id: made.json.id, scale: 2 } });
    expect(created.status).toBe(503);
    expect(created.json.error.message).toMatch(/not installed/);
    const caps = await server.call('/v1/capabilities', { key, method: 'GET' });
    expect(caps.json.generators.some((g: { kind: string }) => g.kind === 'upscale')).toBe(false);
  });
});
