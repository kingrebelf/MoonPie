#!/usr/bin/env node
// Starts a real Moon-Pie server for end-to-end work on the web UI, without touching a GPU:
//   - a fresh (or given) MOONPIE_HOME with a config.json written here,
//   - listeners on 127.0.0.1:7720 (full), 7721 (public-api), 7722..7725 (studio:images|3d|sound|video),
//   - the pool in `simulate` mode on a pretend 4 x 32 GB machine,
//   - every generator model played by workers/dev/fake_worker.py --valid-media (small real PNG/WAV/GLB/MP4 files),
//   - the LLM as `external` entries on an already running OpenAI-compatible upstream (default 127.0.0.1:18500),
//     shown under the production ids `qwen3.8-27b` and `qwen3.8-27b-uncensored`.
// The monitor's collectors are the real ones (nvidia-smi and /proc are read-only).
//
// Usage: node e2e/real-server.mjs [--home <dir>] [--fresh] [--print-config]
// The setup token is in <home>/secrets/setup-token until the wizard completes.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');
const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const opt = (name) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] : undefined;
};

// Six consecutive ports from E2E_PORT_BASE (default 7720): full, public-api, studio:images|3d|sound|video. Fake workers
// listen from E2E_WORKER_PORT_BASE (default 9600). Give each concurrently running test server its own bases.
const PORT_BASE = Number(process.env.E2E_PORT_BASE ?? 7720);
const WORKER_PORT_BASE = Number(process.env.E2E_WORKER_PORT_BASE ?? 9600);
export const PORTS = { full: PORT_BASE, publicApi: PORT_BASE + 1, images: PORT_BASE + 2, '3d': PORT_BASE + 3, sound: PORT_BASE + 4, video: PORT_BASE + 5 };
/** With E2E_LISTENERS=2 only the full and public-api listeners are bound (enough for work on one area). */
const LISTENERS = Number(process.env.E2E_LISTENERS ?? 6);
const WEB_DIR = process.env.E2E_WEB_DIR ? resolve(process.env.E2E_WEB_DIR) : null;
/**
 * The local "model files" server for the download flow (see fixture-server.mjs, which also explains why the server
 * is then started through `createApp` with test hooks instead of the CLI). E2E_NO_FIXTURE=1 starts the plain CLI.
 */
export const FIXTURE_PORT = Number(process.env.E2E_FIXTURE_PORT ?? WORKER_PORT_BASE + 45);
const WITH_FIXTURE = process.env.E2E_NO_FIXTURE !== '1';
const UPSTREAM = process.env.MOONPIE_DEV_MODEL_URL ?? 'http://127.0.0.1:18500';
const UPSTREAM_MODEL = process.env.MOONPIE_DEV_MODEL_NAME ?? 'moonpie-dev';
const PYTHON = join(REPO, 'workers/.venv/bin/python');
const MANIFEST = join(REPO, 'workers/dev/fake_manifest.json');

function fake(kind, files, extra = {}, spec = {}) {
  return {
    manifest: MANIFEST,
    kind,
    host_ram_mb: 0,
    gpus_per_replica: 1,
    idle_ttl_s: 0,
    spawn: { cmd: PYTHON, args: ['--load-seconds', '1.5', '--valid-media'] },
    dev_spec: { duration_s: 4, steps: 8, stages: ['preparing', 'generating', 'saving'], files: files.map((name) => ({ name })), ...spec },
    ...extra,
  };
}

export function buildConfig(home) {
  return {
    listeners: [
      { name: 'main', host: '127.0.0.1', port: PORTS.full, profile: 'full' },
      { name: 'public', host: '127.0.0.1', port: PORTS.publicApi, profile: 'public-api' },
      { name: 'images', host: '127.0.0.1', port: PORTS.images, profile: 'studio:images' },
      { name: '3d', host: '127.0.0.1', port: PORTS['3d'], profile: 'studio:3d' },
      { name: 'sound', host: '127.0.0.1', port: PORTS.sound, profile: 'studio:sound' },
      { name: 'video', host: '127.0.0.1', port: PORTS.video, profile: 'studio:video' },
    ].slice(0, LISTENERS),
    web: { dir: WEB_DIR ?? join(REPO, 'apps/web/dist'), downloads_dir: join(home, 'downloads') },
    models: {
      default_llm: 'qwen3.8-27b',
      llm: [
        { id: 'qwen3.8-27b', label: 'Qwen3.8 27B', type: 'external', url: UPSTREAM, upstream_model: UPSTREAM_MODEL, slots: 4, ctx_per_slot: 16384, aliases: ['qwen3.8-flash-next'] },
        { id: 'qwen3.8-27b-uncensored', label: 'Qwen3.8 27B Uncensored', type: 'external', url: UPSTREAM, upstream_model: UPSTREAM_MODEL, slots: 2, ctx_per_slot: 16384, aliases: ['qwen3.8-27b-obliterated'] },
      ],
    },
    pool: {
      simulate: true,
      gpus: [0, 1, 2, 3].map((index) => ({ index, vram_mb: 32768, name: 'Simulated V100 32GB' })),
      tick_ms: 250,
      min_residency_s: 5,
      wait_free_s: 5,
      worker_port_base: WORKER_PORT_BASE,
      load_retry: { max_failures: 3, backoff_s: 2, avoid_gpu_s: 10, unhealthy_retry_s: 30 },
      models: {
        image: fake('image', ['image.png'], { home: [2], eligible: [2, 1, 3, 0], vram_mb: 22500 }),
        cutout: fake('cutout', ['image.png'], { home: [2], eligible: [2, 1, 3, 0], vram_mb: 2000 }, { duration_s: 1, steps: 3 }),
        '3d': fake('3d', ['mesh.npz', 'voxels.t2vox.pt', 'in0.png'], { home: [1], eligible: [1, 2, 3, 0], vram_mb: 24000 }, { duration_s: 5, steps: 10 }),
        '3d-post': fake('3d', ['export.glb'], { vram_mb: 0, gpus_per_replica: 0 }, { duration_s: 0.3, steps: 2 }),
        sound: fake('sound', ['audio.wav'], { home: [3], eligible: [3, 1, 2, 0], vram_mb: 15500 }),
        'sound-sa3': fake('sound', ['audio.wav'], { home: [3], eligible: [3, 1, 2, 0], vram_mb: 3000 }, { duration_s: 2, steps: 4 }),
        video: fake('video', ['video.mp4', 'poster.jpg', 'last.png'], { eligible: [2, 1], vram_mb: 30000, idle_ttl_s: 20, max_replicas: 1 }, { duration_s: 8, steps: 16 }),
        // The avatar's voice and face workers: the fake worker plays their ops (voices, stt, tts, speak, prepare).
        avatar: fake('avatar', ['speak.mp4'], { eligible: [1, 2], vram_mb: 14000, idle_ttl_s: 20, capacity: 2 }, { duration_s: 0.15, steps: 3, preview: true }),
        voice: fake('voice', ['speech.mp3'], { eligible: [1, 2], vram_mb: 8000, idle_ttl_s: 20 }, { duration_s: 1, steps: 2 }),
        // CosyVoice 3 as a second voice engine (the voice studio's engine picker); IndexTTS-2 is left out, so it shows as not installed.
        'voice-cosyvoice': fake('voice', ['speech.mp3'], { eligible: [1, 2], vram_mb: 9000, idle_ttl_s: 20 }, { duration_s: 1, steps: 2 }),
      },
    },
    monitor: { fast_interval_s: 2, idle_interval_s: 5 },
    // One browser driving every view back to back loads far more files a minute than a person does.
    // The owner made in the wizard is not asked for a recovery email here (no mail server in this run); the
    // account-security run (account-security.mjs) switches it on with its own fake SMTP server.
    // The model library may browse the models directory and `e2e-local/` (the models step puts a GGUF there).
    // A model the library registers and test-loads runs the fake llama-server of the server's tests: never a GPU.
    settings: { limits: { ip_rpm: 6000 }, auth: { require_owner_email: false }, llm: { binary: join(REPO, 'apps/server/test/fake-llama.mjs'), port_base: WORKER_PORT_BASE + 60 }, models: { local_roots: [join(home, 'models'), join(home, 'e2e-local')], upload_chunk_bytes: 1048576 } },
    agents: { sessions: { context_windows: { 'qwen3.8-27b': 16384, 'qwen3.8-27b-uncensored': 16384 } } },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let home = opt('home');
  if (!home) home = mkdtempSync(join(tmpdir(), 'moonpie-e2e-'));
  home = resolve(home);
  if (flag('fresh') && existsSync(home)) rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(join(home, 'downloads'), { recursive: true });
  mkdirSync(join(home, 'e2e-local'), { recursive: true });
  const config = buildConfig(home);
  if (flag('print-config')) {
    process.stdout.write(`${JSON.stringify(config, null, 2)}\n`);
    process.exit(0);
  }
  if (!existsSync(join(home, 'config.json'))) writeFileSync(join(home, 'config.json'), JSON.stringify(config, null, 2));
  process.stderr.write(`moonpie e2e server: home ${home}\n  UI http://127.0.0.1:${PORTS.full}\n`);
  const child = WITH_FIXTURE
    ? spawn(process.execPath, [join(HERE, 'fixture-server.mjs'), '--home', home, '--fixture-port', String(FIXTURE_PORT)], { stdio: 'inherit', env: { ...process.env, MOONPIE_HOME: home } })
    : spawn(join(REPO, 'apps/server/bin/moonpie-server'), ['start', '--home', home], { stdio: 'inherit', env: { ...process.env, MOONPIE_HOME: home } });
  const stop = () => child.kill('SIGTERM');
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  child.on('exit', (code) => process.exit(code ?? 0));
}
