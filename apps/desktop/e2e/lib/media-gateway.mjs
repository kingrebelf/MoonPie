// A private Moon-Pie server for the media end-to-end test: its own MOONPIE_HOME, ports in 7700-7709, a simulated
// GPU pool whose generators are all played by the GPU-free fake worker (workers/dev/fake_worker.py --valid-media,
// small real PNG / GLB / WAV files), and the scripted media model (media-llm.mjs) as its language model.
// Installed: image, cutout, 3d (+ 3d-post), sound (+ sound-sa3), voice. Not installed: video, avatar.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { request as httpRequest, createServer as createHttpServer } from 'node:http';
import { resolve } from 'node:path';
import { desktopDir } from './launch.mjs';
import { startMediaLlm } from './media-llm.mjs';

const repo = resolve(desktopDir, '../..');
const bin = resolve(repo, 'apps/server/bin/moonpie-server');
const python = resolve(repo, 'workers/.venv/bin/python');
const manifest = resolve(repo, 'workers/dev/fake_manifest.json');

function free(port) {
  return new Promise((r) => {
    const s = createServer();
    s.once('error', () => r(false));
    s.listen(port, '127.0.0.1', () => s.close(() => r(true)));
  });
}
async function ports(n) {
  const out = [];
  for (let p = 7700; p <= 7709 && out.length < n; p++) if (await free(p)) out.push(p);
  if (out.length < n) throw new Error('no free ports in 7700-7709');
  return out;
}

function fake(kind, files, { gpus = 1, home = [0], seconds = 0.6 } = {}) {
  return {
    enabled: true,
    manifest,
    kind,
    home: gpus ? home : [],
    ...(gpus ? { eligible: [0, 1] } : {}),
    vram_mb: gpus ? 1000 : 0,
    host_ram_mb: 0,
    gpus_per_replica: gpus,
    idle_ttl_s: 0,
    spawn: { cmd: python, args: ['--load-seconds', '0.2', '--valid-media'] },
    dev_spec: { duration_s: seconds, steps: 4, stages: ['preparing', 'generating', 'saving'], files: files.map((f) => (typeof f === 'string' ? { name: f, bytes: 4096 } : f)) },
  };
}

export const INSTALLED = ['image', 'cutout', '3d', '3d-post', 'sound', 'sound-sa3', 'voice'];

const SCOPE = { image: 'images', cutout: 'images', '3d': '3d', sound: 'sound', video: 'video', voice: 'voice', avatar: 'avatar' };
const GEN = [
  { kind: 'image', title: 'FLUX.2 Klein 4B (fake)', state: 'ready', limits: { steps: [1, 12], variations: [1, 4], max_references: 4 }, defaults: { width: 1024, height: 1024, steps: 4 } },
  { kind: 'cutout', title: 'BiRefNet (fake)', state: 'ready', limits: {}, defaults: {} },
  { kind: '3d', title: 'TRELLIS.2 (fake)', state: 'cold', wait_s: 95, limits: { variations: [1, 4] }, defaults: {}, engines: [{ id: 'trellis2', label: 'TRELLIS.2', model: '3d', state: 'cold', wait_s: 95 }] },
  { kind: 'sound', title: 'MOSS-SoundEffect (fake)', state: 'ready', limits: { seconds: [0.5, 30] }, defaults: { engine: 'moss', seconds: 5 }, engines: [{ id: 'moss', label: 'MOSS-SoundEffect', model: 'sound', state: 'ready', wait_s: 0 }, { id: 'sa3', label: 'Stable Audio 3', model: 'sound-sa3', state: 'cold', wait_s: 60 }] },
  { kind: 'voice', title: 'Kokoro 82M (fake)', state: 'ready', limits: { speed: [0.5, 2], max_chars: 4096 }, defaults: { voice: 'af_heart', speed: 1, response_format: 'mp3' }, voices: ['af_heart'] },
];

/**
 * Until the server has `GET /v1/capabilities`, a small proxy in front of it answers that route from the installed
 * fake generators and the key's scopes (`/api/auth/whoami`), and passes everything else through untouched.
 */
async function capabilitiesShim(upstream, port) {
  const server = createHttpServer((req, res) => {
    if (req.method === 'GET' && (req.url ?? '').split('?')[0] === '/v1/capabilities') {
      void (async () => {
        const who = await fetch(`${upstream}/api/auth/whoami`, { headers: { authorization: req.headers.authorization ?? '' } });
        if (!who.ok) return void res.writeHead(who.status, { 'content-type': 'application/json' }).end(await who.text());
        const scopes = (await who.json()).scopes ?? [];
        const generators = GEN.map((g) => ({ wait_s: 0, detail: g.state === 'ready' ? 'Ready.' : `Loads on first use, ~${Math.round((g.wait_s ?? 0) / 60)} min on 1 GPU.`, gpus: 1, run_s: 3, job_schema: {}, model: g.kind, ...g, scope: SCOPE[g.kind], allowed: scopes.includes(SCOPE[g.kind]) || scopes.includes('admin') }));
        if (!generators.some((g) => g.allowed)) return void res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: 'scope_denied', message: 'This key has no generator scope.' } }));
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ object: 'capabilities', scopes, generators, version: 'e2e-shim' }));
      })().catch(() => res.writeHead(502).end());
      return;
    }
    const target = new URL(req.url ?? '/', upstream);
    const fwd = httpRequest(target, { method: req.method, headers: { ...req.headers, host: target.host } }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    });
    fwd.on('error', () => res.destroy());
    req.pipe(fwd);
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => (server.closeAllConnections(), server.close(() => r()))) };
}

export async function startMediaGateway(home) {
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  const [port, llmPort, shimPort] = await ports(3);
  const llm = await startMediaLlm(llmPort);
  const config = {
    listeners: [{ name: 'main', host: '127.0.0.1', port, profile: 'full' }],
    models: { default_llm: 'qwen3.8-27b', llm: [{ id: 'qwen3.8-27b', type: 'external', url: llm.url, slots: 2, upstream_model: 'moonpie-dev' }] },
    pool: {
      enabled: true,
      simulate: true,
      gpus: [
        { index: 0, vram_mb: 32768 },
        { index: 1, vram_mb: 32768 },
      ],
      workers_dir: resolve(repo, 'workers'),
      externals: [],
      llm: {},
      models: {
        image: fake('image', ['image.png'], { home: [0], seconds: 1.2 }),
        cutout: fake('cutout', [{ name: 'image.png', bytes: 4096, kind: 'cutout' }], { home: [0] }),
        '3d': fake('3d', ['mesh.npz', 'voxels.t2vox.pt', 'in0.png'], { home: [1] }),
        '3d-post': fake('3d', ['export.glb'], { gpus: 0 }),
        sound: fake('sound', ['audio.wav'], { home: [1] }),
        'sound-sa3': fake('sound', ['audio.wav'], { home: [1] }),
        voice: fake('voice', ['speech.mp3'], { home: [0], seconds: 0.2 }),
      },
    },
    monitor: { nvidia_smi: '' },
  };
  writeFileSync(resolve(home, 'config.json'), JSON.stringify(config, null, 2));
  const env = { ...process.env, MOONPIE_HOME: home, MOONPIE_OWNER_PASSWORD: 'desktop-media-e2e-owner' };
  const cli = (args) => execFileSync(bin, args, { env, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  cli(['create-owner', '--username', 'owner']);
  const keys = {
    media: cli(['create-key', '--name', 'e2e-media', '--scopes', 'llm,agents,images,3d,sound,video,voice,avatar']),
    plain: cli(['create-key', '--name', 'e2e-plain', '--scopes', 'llm']),
  };
  const child = spawn(bin, ['start', '--log', 'file'], { env, stdio: 'ignore', detached: false });
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      if ((await fetch(`${url}/health`)).ok) break;
    } catch {
      /* not up yet */
    }
    if (child.exitCode !== null) throw new Error(`media gateway exited with ${child.exitCode}`);
    if (Date.now() > deadline) throw new Error('media gateway did not start');
    await new Promise((r) => setTimeout(r, 200));
  }
  const probe = await fetch(`${url}/v1/capabilities`, { headers: { authorization: `Bearer ${keys.media}` } });
  const shim = probe.status === 404 ? await capabilitiesShim(url, shimPort) : null;
  return {
    url: shim?.url ?? url,
    keys,
    llm,
    shimmed: !!shim,
    stop: async () => {
      child.kill('SIGTERM');
      await llm.close();
      await shim?.close();
    },
  };
}
