import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newIncognitoSessionId } from '@moonpie/shared';
import { startGenServer, waitJob, type GenServer } from './helpers.js';

/** Incognito generator jobs (docs/INCOGNITO.md): kept in memory, files apart, never listed, deleted on end / TTL / start. */
describe('generator jobs: incognito', () => {
  let server: GenServer;
  let key: string;
  let keyId: string;
  let other: string;
  beforeAll(async () => {
    server = await startGenServer();
    const owner = server.createKey({ name: 'owner', daily_job_quota: 100 });
    key = owner.key;
    keyId = owner.api_key.id;
    other = server.createKey({ name: 'other' }).key;
  });
  afterAll(async () => {
    await server.close();
  });

  const incognitoDir = (): string => join(server.home, 'outputs', 'incognito');
  const jobRow = (id: string): unknown => server.app.ctx.db.get('SELECT id FROM jobs WHERE id = ?', id);

  async function makeImage(session: string, prompt = 'a secret garden'): Promise<Record<string, any>> { // eslint-disable-line @typescript-eslint/no-explicit-any
    const created = await server.call('/v1/images/generations', { key, headers: { 'x-moonpie-incognito': session }, body: { prompt, width: 512, height: 512 } });
    expect(created.status).toBe(202);
    return waitJob(server, key, created.json.id);
  }

  it('keeps the job out of the database and the library, files in the incognito area, served to the owner only', async () => {
    const session = newIncognitoSessionId();
    const usedBefore = server.app.ctx.usage.dayJobs(keyId);
    const job = await makeImage(session);
    expect(job).toMatchObject({ state: 'succeeded', incognito: true });
    expect(typeof job.expires_at).toBe('number');
    expect(jobRow(job.id)).toBeUndefined();
    expect(existsSync(join(incognitoDir(), 'images', job.id, 'image.png'))).toBe(true);
    expect(existsSync(join(server.home, 'outputs', 'images', job.id))).toBe(false);

    // Not in the library, with or without a search for its prompt.
    const library = await server.call('/v1/jobs?kind=image', { key });
    expect(library.json.jobs.map((j: { id: string }) => j.id)).not.toContain(job.id);
    expect((await server.call('/v1/images?q=secret', { key })).json.images).toHaveLength(0);
    // Listed for its own incognito session only.
    const listed = await server.call('/v1/jobs?kind=image', { key, headers: { 'x-moonpie-incognito': session } });
    expect(listed.json.jobs.map((j: { id: string }) => j.id)).toEqual([job.id]);
    expect((await server.call('/v1/jobs?kind=image', { key, headers: { 'x-moonpie-incognito': newIncognitoSessionId() } })).json.jobs).toHaveLength(0);
    // The owner can fetch it (with or without the header); another key cannot.
    expect((await server.call(`/v1/jobs/${job.id}/result`, { key })).status).toBe(200);
    expect((await server.call(`/v1/jobs/${job.id}`, { key: other })).status).toBe(404);
    expect((await server.call(`/v1/jobs/${job.id}/result`, { key: other })).status).toBe(404);
    // The daily quota still counts it.
    const usedAfter = server.app.ctx.usage.dayJobs(keyId);
    expect(usedAfter).toBe(usedBefore + 1);
    // And the usage row carries no prompt (usage_events has no text columns at all).
    const info = await server.call('/v1/incognito', { key });
    expect(info.json).toMatchObject({ enabled: true, media_ttl_s: 3600, jobs: 1 });
  });

  it('ending the incognito session deletes its jobs and files; other sessions stay', async () => {
    const session = newIncognitoSessionId();
    const keep = newIncognitoSessionId();
    const job = await makeImage(session);
    const kept = await makeImage(keep);
    // Another key cannot end the owner's session.
    expect((await server.call('/v1/incognito/end', { key: other, headers: { 'x-moonpie-incognito': session }, body: {} })).json.removed).toBe(0);
    const ended = await server.call('/v1/incognito/end', { key, headers: { 'x-moonpie-incognito': session }, body: {} });
    expect(ended.status).toBe(200);
    expect(ended.json).toMatchObject({ ended: true, session, removed: 1 });
    expect((await server.call(`/v1/jobs/${job.id}`, { key })).status).toBe(404);
    expect(existsSync(join(incognitoDir(), 'images', job.id))).toBe(false);
    expect((await server.call(`/v1/jobs/${kept.id}`, { key })).status).toBe(200);
    // By body, as a beacon-like caller would.
    expect((await server.call('/v1/incognito/end', { key, body: { session: keep } })).json.removed).toBe(1);
    expect((await server.call(`/v1/jobs/${kept.id}`, { key })).status).toBe(404);
    expect((await server.call('/v1/incognito/end', { key, body: {} })).status).toBe(400);
  });

  it('deletes incognito jobs past their lifetime', async () => {
    const job = await makeImage(newIncognitoSessionId());
    const jobs = server.generators.jobs!;
    expect(jobs.sweepIncognito(Date.now() / 1000 + 60)).toBe(0);
    // The first test left one behind as well (its session was never ended).
    expect(jobs.sweepIncognito(Date.now() / 1000 + 3601)).toBe(2);
    expect((await server.call(`/v1/jobs/${job.id}`, { key })).status).toBe(404);
    expect(existsSync(join(incognitoDir(), 'images', job.id))).toBe(false);
  });

  it('refuses what is stored by design, and a bad header', async () => {
    const headers = { 'x-moonpie-incognito': newIncognitoSessionId() };
    const voice = await server.call('/v1/audio/voices/blends', { key, headers, body: { name: 'x', voices: [] } });
    expect(voice.status).toBe(409);
    expect(voice.json.error.code).toBe('incognito_unavailable');
    expect((await server.call('/v1/jobs', { key, headers: { 'x-moonpie-incognito': 'no spaces allowed' } })).status).toBe(400);
  });

  it('refuses incognito requests when the owner turned it off', async () => {
    server.app.ctx.config.patch({ settings: { incognito: { enabled: false } } });
    try {
      const refused = await server.call('/v1/images/generations', { key, headers: { 'x-moonpie-incognito': '1' }, body: { prompt: 'x' } });
      expect(refused.status).toBe(403);
      expect(refused.json.error.code).toBe('incognito_disabled');
    } finally {
      server.app.ctx.config.patch({ settings: { incognito: { enabled: true } } });
    }
  });

  it('clears the incognito area at start: nothing of an earlier run survives', async () => {
    const job = await makeImage(newIncognitoSessionId());
    // A leftover a crashed run could leave behind, too.
    mkdirSync(join(incognitoDir(), 'sound', 'snd_leftoverleftover'), { recursive: true });
    writeFileSync(join(incognitoDir(), 'sound', 'snd_leftoverleftover', 'audio.wav'), 'x');
    await server.stopApp();
    await server.restartApp();
    expect(existsSync(incognitoDir()) ? readdirSync(incognitoDir()) : []).toEqual([]);
    expect((await server.call(`/v1/jobs/${job.id}`, { key })).status).toBe(404);
  });
});
