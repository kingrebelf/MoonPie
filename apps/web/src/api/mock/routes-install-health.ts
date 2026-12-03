/**
 * Mock model install health (`/api/pool/install-health*`), answering as `apps/server/src/install-health/index.ts`
 * does: the core workers installed, two optional speech engines set up and three not. A self-check "runs" for a
 * moment and then passes, except IndexTTS-2, whose weights are missing. Who may call it is decided in `index.ts`
 * (`/api/pool/...` other than the snapshot needs `admin`).
 */
import { OPTIONAL_WORKERS } from '../types';
import type { InstallHealthCheck, InstallHealthReport, InstallHealthRun, InstallHealthWorker } from '../types';
import { err, json, notFound, sleep } from './router';
import type { Router } from './router';
import { recordAudit } from './state';

const RUNTIME = '/srv/moonpie/runtime';

interface Seed { id: string; title: string; kind: string; configured: boolean; installed: boolean; missing?: string[]; gb?: number; fails?: InstallHealthCheck[] }

const SEEDS: Seed[] = [
  { id: 'image', title: 'Image: FLUX.2 Klein', kind: 'image', configured: true, installed: true, gb: 31 },
  { id: 'image-upscale', title: 'Upscaler (Real-ESRGAN)', kind: 'image', configured: false, installed: false, gb: 0.13, missing: [`Weight file: RealESRGAN_x4plus.pth at ${RUNTIME}/models/upscale`] },
  { id: 'image-zimage', title: 'Image: Z-Image-Turbo', kind: 'image', configured: false, installed: false, gb: 33, missing: [`Weight file: diffusion_pytorch_model-00001-of-00003.safetensors at ${RUNTIME}/hf/hub/models--Tongyi-MAI--Z-Image-Turbo/…/transformer`] },
  { id: 'cutout', title: 'Cutout: background removal', kind: 'cutout', configured: true, installed: true, gb: 1 },
  { id: '3d', title: '3D: TRELLIS.2', kind: '3d', configured: true, installed: true, gb: 16 },
  { id: 'sound', title: 'Sound: MOSS sound effects', kind: 'sound', configured: true, installed: true, gb: 9 },
  { id: 'voice', title: 'Voice: Kokoro + Chatterbox speech, faster-whisper listening', kind: 'voice', configured: true, installed: true, gb: 5 },
  { id: 'video', title: 'Video: Wan 2.2', kind: 'video', configured: true, installed: false, missing: [`Optional file: transformer-lightning-fp8.safetensors (built at the first load) at ${RUNTIME}/models/video/cache`], gb: 64 },
  { id: 'voice-cosyvoice', title: 'Voice: Fun-CosyVoice 3', kind: 'voice', configured: true, installed: true, gb: 5 },
  {
    id: 'voice-indextts', title: 'Voice: IndexTTS-2', kind: 'voice', configured: false, installed: false, gb: 9,
    missing: [`Weight file: gpt.pth at ${RUNTIME}/models/voice/indextts2/IndexTTS-2/gpt.pth`, `Weight file: s2mel.pth at ${RUNTIME}/models/voice/indextts2/IndexTTS-2/s2mel.pth`],
    fails: [{ name: 'gpt', ok: false, required: true, detail: `${RUNTIME}/models/voice/indextts2/IndexTTS-2/gpt.pth` }],
  },
  { id: 'sound-sa3', title: 'Stable Audio 3 Small SFX', kind: 'sound', configured: false, installed: false, gb: 3, missing: [`Python environment: ${RUNTIME}/envs/sa3/bin/python was not found (create the worker's environment; see its README)`, 'Weight file: model.safetensors at …/stable-audio-3-small-sfx/model.safetensors'] },
  { id: 'music-levo', title: 'LeVo 2 (SongGeneration v2)', kind: 'music', configured: false, installed: false, gb: 28, missing: [`Python environment: ${RUNTIME}/envs/music-levo/bin/python was not found (create the worker's environment; see its README)`] },
  { id: 'music-voice', title: 'Seed-VC voice swap', kind: 'music', configured: false, installed: false, gb: 2.5, missing: [`Weight file: DiT_seed_v2_uvit_whisper_base_f0_44k_bigvgan_pruned_ft_ema_v2.pth at ${RUNTIME}/models/music/seed-vc/seed-vc`] },
  { id: 'render', title: 'Render: Blender + Cycles', kind: 'render', configured: false, installed: false, gb: 1, missing: [`Optional file: Blender at ${RUNTIME}/tools/blender-4.2.23-linux-x64/blender (unpack the Blender 4.2 Linux tarball under $STUDIO_TOOLS_DIR)`] },
];

const last = new Map<string, InstallHealthRun>();
const running = new Set<string>();

function row(seed: Seed): InstallHealthWorker {
  const optional = OPTIONAL_WORKERS[seed.id];
  const missing = seed.missing ?? [];
  const pythonFound = !missing.some((m) => m.startsWith('Python environment'));
  const required = missing.filter((m) => m.startsWith('Weight file')).length;
  return {
    id: seed.id,
    title: seed.title,
    kind: seed.kind,
    optional: optional !== undefined,
    adds: optional?.adds ?? null,
    configured: seed.configured,
    enabled: seed.configured,
    install: {
      python: `${RUNTIME}/envs/${seed.id}/bin/python`,
      python_found: pythonFound,
      entry_found: true,
      required_paths: 4,
      required_paths_missing: required,
      optional_paths_missing: missing.filter((m) => m.startsWith('Optional')).length,
      missing,
      download_bytes: seed.gb ? Math.round(seed.gb * 1e9) : null,
      installed: seed.installed || (pythonFound && required === 0),
    },
    running: running.has(seed.id),
    last: last.get(seed.id) ?? null,
    problem: null,
  };
}

function report(): InstallHealthReport {
  return { workers: SEEDS.map(row), timeout_s: 240, concurrency: 2 };
}

async function run(seed: Seed): Promise<void> {
  running.add(seed.id);
  const started = Date.now();
  await sleep(900 + Math.round(Math.random() * 800));
  const checks: InstallHealthCheck[] = [
    { name: 'manifest', ok: true, required: true, detail: `workers/${seed.id}/manifest.json` },
    { name: 'import:torch', ok: true, required: true, detail: '2.9.1+cu128' },
    { name: 'import:numpy', ok: true, required: true, detail: '2.3.4' },
    { name: 'cuda', ok: false, required: false, detail: 'torch 2.9.1+cu128: CUDA is not available (CUDA_VISIBLE_DEVICES=)' },
    ...(seed.fails ?? []),
  ];
  const failed = checks.some((c) => !c.ok && c.required);
  last.set(seed.id, { outcome: failed ? 'fail' : 'pass', started_at: Math.floor(started / 1000), duration_ms: Date.now() - started, exit_code: failed ? 1 : 0, python: '3.11.18', checks, error: null, stderr_tail: failed ? 'WARNING: some weights are missing' : '' });
  running.delete(seed.id);
}

export function registerInstallHealth(router: Router): void {
  router.get('/api/pool/install-health', () => json(report()));

  router.post('/api/pool/install-health/check', () => {
    const started: string[] = [];
    for (const seed of SEEDS) {
      const r = row(seed);
      if (!r.install.python_found || running.has(seed.id)) continue;
      started.push(seed.id);
      void run(seed);
    }
    recordAudit('pool.install_health.check_all', null, { workers: started });
    return json(report(), 202);
  });

  router.post('/api/pool/install-health/:id/check', async (ctx) => {
    const id = ctx.params['id'] ?? '';
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) return err(400, 'invalid_request', 'worker id: lowercase letters, digits and dashes');
    const seed = SEEDS.find((s) => s.id === id);
    if (!seed) return notFound(`there is no worker ${id}`);
    recordAudit('pool.install_health.check', id);
    if (!row(seed).install.python_found) {
      last.set(id, { outcome: 'error', started_at: Math.floor(Date.now() / 1000), duration_ms: 0, exit_code: null, python: null, checks: [], error: `${row(seed).install.python} was not found: the worker's Python environment is not installed`, stderr_tail: '' });
    } else if (running.has(id)) {
      while (running.has(id)) await sleep(100);
    } else await run(seed);
    return json(row(seed));
  });
}
