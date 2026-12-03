/**
 * Server-side agent sessions with the media tools: the scripted model asks for "an image of a moon pie, cut out,
 * turned into a 3D model, plus a crunchy bite sound"; the tools run through the generators' job system as the
 * session's owner (fake workers) and write the files into the project. A key without generator scopes gets no
 * media tools at all, and one with only `images` gets only the image tools.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentSession, ConfigInput } from '@moonpie/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentsExtension } from '../../src/agents/index.js';
import { createApp, type App } from '../../src/app.js';
import { createGenerators } from '../../src/generators/index.js';
import { FakeGpuProbe, createPool } from '../../src/pool/index.js';
import { rawRequest } from '../helpers.js';
import { pictureModels, serverPorts, WORKER_PYTHON } from '../generators/helpers.js';
import { script, startFakeLlm, waitFor, type FakeLlm } from './helpers.js';

/** Opt-in: also open the session in the web Agents view (apps/web/dist) with Playwright and screenshot the cards. */
const WEB_E2E = process.env.MEDIA_WEB_E2E === '1';
const WEB_DIST = join(import.meta.dirname, '../../../web/dist');
const SHOTS = join(import.meta.dirname, '../../../web/screenshots');

const MEDIA_TOOLS = ['list_media_capabilities', 'generate_image', 'edit_image', 'remove_background', 'image_to_3d', 'generate_sound', 'generate_speech', 'generate_video'];

describe('agent sessions with media tools', () => {
  let llm: FakeLlm;
  let app: App;
  let home: string;
  let port: number;
  const call = (path: string, options: Parameters<typeof rawRequest>[2] = {}) => rawRequest(port, path, options);

  beforeAll(async () => {
    llm = await startFakeLlm();
    [port] = (await serverPorts(1)) as [number];
    home = mkdtempSync(join(tmpdir(), 'moonpie-media-agents-'));
    // Real (tiny) GLB and WAV files too, so the web cards have something to render.
    const valid = { spawn: { cmd: WORKER_PYTHON, args: ['--load-seconds', '0.2', '--valid-media'] } };
    const models = pictureModels({ '3d': valid, '3d-post': valid, sound: valid }) as Record<string, unknown>;
    delete models.avatar;
    const config: ConfigInput = {
      listeners: [{ name: 'main', host: '127.0.0.1', port, profile: 'full' }],
      models: { llm: [{ id: 'test-model', type: 'external', url: llm.url.replace(/\/v1\/?$/, ''), slots: 4, upstream_model: 'fake-model' }] },
      pool: { gpus: [0, 1, 2, 3].map((index) => ({ index, vram_mb: 32768 })), tick_ms: 100, probe_ttl_ms: 0, min_residency_s: 0, wait_free_s: 5, worker_port_base: 9700, load_retry: { max_failures: 3, backoff_s: 0.2, avoid_gpu_s: 1, unhealthy_retry_s: 0 }, models },
      agents: { projects: { quota_check_interval_s: 1 } },
      ...(WEB_E2E ? { web: { dir: WEB_DIST } } : {}),
      settings: { limits: { ip_auth_failures_per_min: 100_000, ip_rpm: 0 } },
    } as ConfigInput;
    writeFileSync(join(home, 'config.json'), JSON.stringify(config, null, 2));
    const probe = new FakeGpuProbe([0, 1, 2, 3].map((index) => ({ index, totalMb: 32768, name: 'Fake V100' })));
    probe.hostRamMb = 200000;
    const pool = createPool({ probe });
    const generators = createGenerators(pool.scheduler);
    app = await createApp({ home, log: { destination: 'silent' }, extensions: [pool.extension, generators, agentsExtension({ generators })], schedulerPolicy: pool.scheduler });
    app.ctx.setup.complete();
    await app.start();
  });
  afterAll(async () => {
    await app?.stop();
    await llm?.close();
    rmSync(home, { recursive: true, force: true });
  });

  async function session(key: string, prompt: string): Promise<AgentSession> {
    const project = (await call('/api/projects', { key, body: { name: `media-${Math.random().toString(36).slice(2, 8)}` } })).json as { id: string };
    const created = await call(`/api/projects/${project.id}/sessions`, { key, body: { permission_mode: 'auto', model: 'test-model' } });
    expect(created.status, created.text).toBe(201);
    const s = created.json as AgentSession;
    expect((await call(`/api/sessions/${s.id}/messages`, { key, body: { text: prompt } })).status).toBe(202);
    return waitFor(async () => {
      const now = (await call(`/api/sessions/${s.id}`, { key })).json as AgentSession;
      return ['finished', 'failed', 'interrupted'].includes(now.state) ? now : null;
    }, 90_000, 'the session to finish');
  }

  let studioSession: AgentSession | null = null;

  it('makes an image, a cut-out, a 3D model and a sound in the project workspace', async () => {
    const { key } = app.ctx.keys.create({ name: 'studio', scopes: ['agents', 'projects', 'llm', 'images', '3d', 'sound', 'voice'] }, 'system');
    llm.responder = script([
      { toolCalls: [{ name: 'generate_image', arguments: { prompt: 'a moon pie, one object, centred, plain background', name: 'moon pie' } }] },
      { toolCalls: [{ name: 'remove_background', arguments: { image: 'media/image/moon-pie.png' } }] },
      { toolCalls: [{ name: 'image_to_3d', arguments: { image: 'media/cutout/moon-pie-cutout.png', quality: 'fast' } }] },
      { toolCalls: [{ name: 'generate_sound', arguments: { prompt: 'crunchy bite into a moon pie', seconds: 1.5, name: 'crunchy bite' } }] },
      { content: 'Made the image, the cut-out, the 3D model and the sound.' },
    ]);
    const done = await session(key, 'make an image of a moon pie, cut it out, turn it into a 3D model and add a crunchy bite sound');
    expect(done.state).toBe('finished');
    studioSession = done;
    const offered = (llm.requests.find((r) => Array.isArray(r.body.tools))!.body.tools as { function: { name: string } }[]).map((t) => t.function.name);
    expect(offered).toEqual(expect.arrayContaining(MEDIA_TOOLS.filter((n) => n !== 'generate_video')));
    expect(offered).not.toContain('generate_video');
    for (const path of ['media/image/moon-pie.png', 'media/cutout/moon-pie-cutout.png', 'media/3d/moon-pie.glb', 'media/sound/crunchy-bite.wav']) {
      const file = await call(`/api/projects/${done.project_id}/files/${path}?raw=1`, { key });
      expect(file.status, `${path}: ${file.text.slice(0, 200)}`).toBe(200);
    }
    // The result cards' data is in the event log, so the web Agents view shows them after a reload too.
    const transcript = (await call(`/api/sessions/${done.id}/transcript`, { key })).json as { messages: { role: string; content: string }[] };
    expect(transcript.messages.filter((m) => m.role === 'tool').map((m) => m.content.split('\n')[0])).toEqual(['Saved 1 picture:', 'Saved the cut-out:', 'Saved the 3D model:', 'Saved 1 sound:']);
  }, 120_000);

  it('offers only what the owner key may use', async () => {
    const imagesOnly = app.ctx.keys.create({ name: 'pictures', scopes: ['agents', 'projects', 'llm', 'images'] }, 'system');
    const none = app.ctx.keys.create({ name: 'plain', scopes: ['agents', 'projects', 'llm'] }, 'system');
    const seen: string[][] = [];
    llm.responder = (request) => {
      if (Array.isArray(request.body.tools)) seen.push((request.body.tools as { function: { name: string } }[]).map((t) => t.function.name));
      return { content: 'ok' };
    };
    await session(imagesOnly.key, 'hi');
    await session(none.key, 'hi');
    const media = (names: string[]) => names.filter((n) => MEDIA_TOOLS.includes(n));
    expect(media(seen[0]!)).toEqual(['list_media_capabilities', 'generate_image', 'edit_image', 'remove_background']);
    expect(media(seen[1]!)).toEqual([]);
  }, 60_000);

  it.runIf(WEB_E2E && existsSync(join(WEB_DIST, 'index.html')))('shows the result cards in the web Agents view', async () => {
    expect(studioSession).not.toBeNull();
    await app.ctx.users.create('owner', 'media-e2e-password-1', 'owner');
    const login = await call('/api/auth/login', { body: { username: 'owner', password: 'media-e2e-password-1' } });
    expect(login.status, login.text).toBe(200);
    const cookie = /moonpie_session=([^;]+)/.exec(String(login.headers['set-cookie']))![1]!;
    const { chromium } = await import('playwright');
    const browser = await chromium.launch();
    try {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 1600 }, colorScheme: 'dark' });
      await ctx.addCookies([{ name: 'moonpie_session', value: cookie, domain: '127.0.0.1', path: '/' }]);
      const page = await ctx.newPage();
      await page.goto(`http://127.0.0.1:${port}/agents/sessions/${studioSession!.id}`);
      // The account-steps page (recovery email, two-factor) may come first on a fresh server: skip what it offers.
      for (let i = 0; i < 4; i++) {
        const skip = page.getByRole('button', { name: /^(Skip|Not now|Later)/ });
        if (!(await skip.first().waitFor({ timeout: 5000 }).then(() => true, () => false))) break;
        await skip.first().click();
        await page.waitForTimeout(800);
      }
      await page.goto(`http://127.0.0.1:${port}/agents/sessions/${studioSession!.id}`);
      await page.waitForTimeout(2000);
      for (const text of ['moon-pie.png', 'moon-pie-cutout.png', 'moon-pie.glb', 'crunchy-bite.wav']) await page.getByText(text).first().waitFor({ timeout: 30_000 });
      const view3d = page.getByRole('button', { name: 'View in 3D' });
      if (await view3d.count()) await view3d.first().click();
      await page.waitForTimeout(2500);
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: join(SHOTS, 'media-agents-session.dark.png'), fullPage: true });
      await page.getByText('moon-pie.png').first().scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(SHOTS, 'media-agents-session-image.dark.png') });
      expect(await page.locator('img[src^="blob:"]').count()).toBeGreaterThan(0);
    } finally {
      await browser.close();
    }
  }, 120_000);
});
