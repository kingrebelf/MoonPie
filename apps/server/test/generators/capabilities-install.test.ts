/**
 * The installer's model choice, end to end on the server side: a config.pool.models shaped like what
 * `moonpie-setup` writes for installer/examples/answers.no-video-avatar.json (video and avatar opted out) registers
 * only the chosen generators, so `GET /v1/capabilities` (what agent sessions offer) lists only those.
 * Every model is played by the GPU-free fake worker.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { machineModels, REPO, startGenServer, type GenServer } from './helpers.js';

/** The pool model ids the installer writes for that answers file (installer/test/model-choice.test.ts pins the same list). */
const INSTALLED = ['3d', '3d-post', 'cutout', 'image', 'sound', 'sound-sa3', 'voice'];
const SKIPPED = ['video', 'avatar'];
const hasRoute = existsSync(join(REPO, 'apps/server/src/generators/capabilities.ts'));

describe('installer model choice → registered generators → /v1/capabilities', () => {
  let server: GenServer;
  beforeAll(async () => {
    const all = machineModels() as Record<string, unknown>;
    server = await startGenServer({ models: Object.fromEntries(INSTALLED.map((id) => [id, all[id]])), workerPortBase: 9620 });
  });
  afterAll(async () => {
    await server?.close();
  });

  it('the pool registers exactly the installed generators', () => {
    for (const id of INSTALLED) expect(server.pool.scheduler.hasGenerator(id), id).toBe(true);
    for (const id of SKIPPED) expect(server.pool.scheduler.hasGenerator(id), id).toBe(false);
  });

  it.runIf(hasRoute)('GET /v1/capabilities lists image, cutout, 3d, sound and voice, but not video or avatar', async () => {
    const { key } = server.createKey({ name: 'caps', scopes: ['images', '3d', 'sound', 'video', 'avatar', 'voice'] });
    const response = await server.call('/v1/capabilities', { key });
    expect(response.status, response.text).toBe(200);
    const kinds = ((response.json as { generators: { kind: string }[] }).generators ?? []).map((entry) => entry.kind);
    expect(kinds).toEqual(expect.arrayContaining(['image', 'cutout', '3d', 'sound', 'voice']));
    expect(kinds).not.toContain('video');
    expect(kinds).not.toContain('avatar');
  });
});
