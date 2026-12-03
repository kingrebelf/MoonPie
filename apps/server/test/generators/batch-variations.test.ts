import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { png, startGenServer, waitJob, type GenServer } from './helpers.js';

/** Variations in one pass (OPT-F04, generators/batch.ts) with the fake worker standing in for the image model. */
describe('image variations in one pass', () => {
  describe('off (default)', () => {
    let server: GenServer;
    let key: string;
    beforeAll(async () => {
      server = await startGenServer();
      key = server.createKey({ name: 'main' }).key;
    });
    afterAll(async () => {
      await server.close();
    });

    it('runs one worker call per variation, as before', async () => {
      expect(server.generators.jobs!.batchSize('image', 'generate')).toBe(1);
      const created = await server.call('/v1/images/generations', { key, body: { prompt: 'three apart', seed: 10, variations: 3 } });
      expect(created.status).toBe(202);
      const jobs = await Promise.all((created.json.ids as string[]).map((id) => waitJob(server, key, id)));
      for (const job of jobs) {
        expect(job.state).toBe('succeeded');
        expect(job.metadata.batch).toBeUndefined();
      }
      const rows = server.app.ctx.db.all<{ params: string }>('SELECT params FROM jobs WHERE id IN (?, ?, ?)', ...(created.json.ids as string[]));
      expect(rows.every((row) => JSON.parse(row.params).meta.batch === undefined)).toBe(true);
    });
  });

  describe('on (generators.batch_variations.image = 4)', () => {
    let server: GenServer;
    let key: string;
    beforeAll(async () => {
      server = await startGenServer({ generators: { batch_variations: { image: 4 } } });
      key = server.createKey({ name: 'main' }).key;
    });
    afterAll(async () => {
      await server.close();
    });

    it('makes every variation in the leader\'s worker call; each job keeps its own id, seed and file', async () => {
      expect(server.generators.jobs!.batchSize('image', 'generate')).toBe(4);
      // The manifest caps it: sound declares no batch.
      expect(server.generators.jobs!.batchSize('sound', 'generate')).toBe(1);
      const created = await server.call('/v1/images/generations', { key, body: { prompt: 'three together', seed: 20, variations: 3 } });
      expect(created.status).toBe(202);
      const [leaderId, ...followerIds] = created.json.ids as string[];
      const jobs = await Promise.all((created.json.ids as string[]).map((id) => waitJob(server, key, id)));
      expect(jobs.map((job) => job.state)).toEqual(['succeeded', 'succeeded', 'succeeded']);
      expect(jobs[0]!.metadata.batch).toEqual({ leader: leaderId, size: 3, joined: 2 });
      jobs.slice(1).forEach((job, index) => {
        expect(job.outputs).toEqual(['image.png']);
        expect(job.metadata).toMatchObject({ seed: 21 + index, batch: { leader: leaderId, size: 3 } });
        expect(job.gpu).toBe(jobs[0]!.gpu);
      });
      // Each file sits in its own job's folder, and the leader's folder has no leftovers.
      const dir = (id: string): string => server.generators.jobs!.dirOf(server.generators.jobs!.get(id)!);
      expect(existsSync(join(dir(leaderId!), 'batch'))).toBe(false);
      const bodies = (created.json.ids as string[]).map((id) => readFileSync(join(dir(id), 'image.png'), 'utf8'));
      expect(new Set(bodies).size).toBe(3);
      expect(bodies[1]).toContain('21\n');
      for (const id of followerIds) expect((await server.call(`/v1/jobs/${id}/result`, { key })).status).toBe(200);
    });

    it('a follower cancelled while it waits ends at once; the others still share the pass', async () => {
      // A job ahead keeps the image replica busy, so the leader is still queued when the cancel comes.
      const blocker = await server.call('/v1/images/generations', { key, body: { prompt: 'ahead', _dev: { duration_s: 1.5, steps: 5 } } });
      const created = await server.call('/v1/images/generations', { key, body: { prompt: 'slow ones', seed: 30, variations: 3 } });
      const [leaderId, second, third] = created.json.ids as string[];
      expect((await server.call(`/v1/jobs/${third}`, { key })).json).toMatchObject({ state: 'queued' });
      const cancelled = await server.call(`/v1/jobs/${third}/cancel`, { key, method: 'POST' });
      expect(cancelled.json).toMatchObject({ state: 'cancelled' });
      expect((await waitJob(server, key, blocker.json.id)).state).toBe('succeeded');
      const [leader, follower] = await Promise.all([waitJob(server, key, leaderId!), waitJob(server, key, second!)]);
      expect(leader.state).toBe('succeeded');
      expect(leader.metadata.batch).toEqual({ leader: leaderId, size: 2, joined: 1 });
      expect(follower).toMatchObject({ state: 'succeeded', metadata: { seed: 31 } });
    });

    it('a follower cancelled during the pass ends cancelled, without a file', async () => {
      const created = await server.call('/v1/images/generations', { key, body: { prompt: 'cancel in pass', seed: 50, variations: 2, _dev: { duration_s: 1.5, steps: 5 } } });
      const [leaderId, followerId] = created.json.ids as string[];
      await waitJob(server, key, followerId!, { until: (job) => job.state === 'running' });
      const cancelled = await server.call(`/v1/jobs/${followerId}/cancel`, { key, method: 'POST' });
      expect(cancelled.status).toBe(200);
      const [leader, follower] = await Promise.all([waitJob(server, key, leaderId!), waitJob(server, key, followerId!)]);
      expect(leader.state).toBe('succeeded');
      expect(leader.metadata.batch).toEqual({ leader: leaderId, size: 2, joined: 0 });
      expect(follower.state).toBe('cancelled');
      expect(follower.outputs).toEqual([]);
    });

    it('when the leader fails, its followers run alone', async () => {
      const created = await server.call('/v1/images/generations', { key, body: { prompt: 'leader fails', variations: 2, _dev: { fail: 'error', fail_at_step: 0 } } });
      const [leaderId, followerId] = created.json.ids as string[];
      const leader = await waitJob(server, key, leaderId!);
      expect(leader.state).toBe('failed');
      // The follower carries the same injected failure, so it fails too, but in its own worker call.
      const follower = await waitJob(server, key, followerId!);
      expect(follower.state).toBe('failed');
      expect(follower.started_at).toBeGreaterThanOrEqual(leader.finished_at);
    });

    it('edits (reference pictures) are never batched, and groups are cut at the configured size', async () => {
      const edit = await server.call('/v1/images/generations', { key, body: { prompt: 'edit two', variations: 2, reference_images_base64: [png().toString('base64')] } });
      const rows = server.app.ctx.db.all<{ params: string }>('SELECT params FROM jobs WHERE id IN (?, ?)', ...(edit.json.ids as string[]));
      expect(rows.every((row) => JSON.parse(row.params).meta.batch === undefined)).toBe(true);
      await Promise.all((edit.json.ids as string[]).map((id) => waitJob(server, key, id)));
    });
  });

  describe('on with a smaller group size', () => {
    let server: GenServer;
    let key: string;
    beforeAll(async () => {
      server = await startGenServer({ generators: { batch_variations: { image: 2 } } });
      key = server.createKey({ name: 'main' }).key;
    });
    afterAll(async () => {
      await server.close();
    });

    it('four variations in two passes of two', async () => {
      const created = await server.call('/v1/images/generations', { key, body: { prompt: 'pairs', seed: 40, variations: 4 } });
      const ids = created.json.ids as string[];
      const jobs = await Promise.all(ids.map((id) => waitJob(server, key, id)));
      expect(jobs.map((job) => job.state)).toEqual(['succeeded', 'succeeded', 'succeeded', 'succeeded']);
      expect(jobs.map((job) => job.metadata.batch?.leader)).toEqual([ids[0], ids[0], ids[2], ids[2]]);
      // Followers carry their own seeds (the fake worker reports its own seed for a leader).
      expect([jobs[1]!.metadata.seed, jobs[3]!.metadata.seed]).toEqual([41, 43]);
    });
  });
});
