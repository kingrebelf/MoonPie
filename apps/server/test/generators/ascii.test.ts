import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asciiSize } from '@moonpie/shared';
import { startGenServer, waitJob, type GenServer } from './helpers.js';

describe('ASCII art sizes (shared by the server and both Studios)', () => {
  it('8 x 14 px a character, rows from the picture\'s shape, like the worker', () => {
    expect(asciiSize(1024, 1024)).toEqual({ columns: 160, rows: 91, width: 1280, height: 1274 });
    expect(asciiSize(1024, 1024, 5)).toMatchObject({ columns: 40 });
    expect(asciiSize(1024, 1024, 9999)).toMatchObject({ columns: 400 });
    expect(asciiSize(0, 10)).toBeNull();
  });
});

describe('POST /v1/images/{id}/ascii', () => {
  let server: GenServer;
  let key: string;
  let source: string;
  beforeAll(async () => {
    server = await startGenServer();
    key = server.createKey({ name: 'main' }).key;
    const made = await server.call('/v1/images/generations', { key, body: { prompt: 'a portrait', name: 'Portrait' } });
    expect(made.status, made.text).toBe(202);
    source = made.json.id;
    expect((await waitJob(server, key, source)).state).toBe('succeeded');
  });
  afterAll(async () => {
    await server.close();
  });

  it('makes a new library image with the image worker\'s ascii op, linked to the original', async () => {
    const created = await server.call(`/v1/images/${source}/ascii`, { key, body: { columns: 120, palette: 'green' } });
    expect(created.status, created.text).toBe(201);
    expect(created.json).toMatchObject({ kind: 'image', parent_id: source, name: 'Portrait (ASCII)', state: 'succeeded' });
    const row = server.app.ctx.db.get<{ params: string }>('SELECT params FROM jobs WHERE id = ?', created.json.id);
    expect(row?.params).toMatch(/"op":"ascii"|"logical_op":"ascii"/);
    expect(row?.params).toMatch(/"palette":"green"/);
    expect(row?.params).toMatch(/"columns":120/);
    // It is in the image library like any picture.
    const library = await server.call('/v1/images?limit=10', { key, method: 'GET' });
    expect(JSON.stringify(library.json)).toContain(created.json.id);
  });

  it('defaults, and refuses bad options and unknown pictures', async () => {
    const plain = await server.call(`/v1/images/${source}/ascii`, { key, body: {} });
    expect(plain.status, plain.text).toBe(201);
    const row = server.app.ctx.db.get<{ params: string }>('SELECT params FROM jobs WHERE id = ?', plain.json.id);
    expect(row?.params).toMatch(/"palette":"cyan"/);
    for (const body of [{ columns: 10 }, { columns: 401 }, { columns: 100.5 }, { palette: 'pink' }, { contrast: 0.5 }, { contrast: 'x' }, { name: 'x'.repeat(81) }]) {
      const bad = await server.call(`/v1/images/${source}/ascii`, { key, body });
      expect(bad.status, JSON.stringify(body)).toBe(422);
    }
    expect((await server.call('/v1/images/img_00000000000000000000/ascii', { key, body: {} })).status).toBe(404);
  });
});
