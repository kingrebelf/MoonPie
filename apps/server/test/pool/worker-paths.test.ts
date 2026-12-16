import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ConfigSchema } from '@moonpie/shared';
import { parsePoolConfig } from '../../src/pool/config.js';
import { buildRegistry, defaultWorkersDir, loadManifest, workerPathRoots } from '../../src/pool/registry.js';
import { WORKER_PATH_DEFAULTS, expandWorkerPaths, resolveWorkerPaths } from '../../src/pool/worker-paths.js';

const WORKERS = defaultWorkersDir();
const REPO = resolve(WORKERS, '..');
const manifestFiles = (): string[] =>
  readdirSync(WORKERS, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => readdirSync(join(WORKERS, entry.name)).filter((name) => /^manifest(\.[a-z]+)?\.json$/.test(name)).map((name) => join(WORKERS, entry.name, name)));

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

describe('worker manifest path roots', () => {
  it('no manifest names a path of one machine', () => {
    for (const file of manifestFiles()) {
      const text = readFileSync(file, 'utf8');
      expect(text, file).not.toMatch(/\/home\/(?!alice\b)[a-z]|\/mnt\/|\/root\//);
    }
  });

  it('resolves roots: config, then environment, then paths.local.json, then defaults under MOONPIE_HOME', () => {
    const base = { home: '/data/mp', userHome: '/home/alice' };
    expect(resolveWorkerPaths(base)).toEqual({
      MOONPIE_RUNTIME: '/data/mp/runtime',
      MOONPIE_HF_HOME: '/data/mp/models/hf',
      MOONPIE_TORCH_HOME: '/home/alice/.cache/torch',
      MOONPIE_VIDEO_SOURCE: '/data/mp/runtime/models/video-source',
      MOONPIE_IMAGE_TORCH_SITE: '/data/mp/runtime/envs/flux2-api/lib/python3.14/site-packages',
      MOONPIE_ZIMAGE_MODEL: '/data/mp/models/hf/hub/models--Tongyi-MAI--Z-Image-Turbo/snapshots/f332072aa78be7aecdf3ee76d5c247082da564a6',
      MOONPIE_UPSCALE_MODELS: '/data/mp/runtime/models/upscale',
      MOONPIE_VOICE_ENVS: '/data/mp/runtime/envs',
      MOONPIE_VOICE_MODELS: '/data/mp/runtime/models/voice',
      MOONPIE_MUSIC_ENVS: '/data/mp/runtime/envs',
      MOONPIE_MUSIC_MODELS: '/data/mp/runtime/models/music',
      MOONPIE_TRAIN_ENVS: '/data/mp/runtime/envs',
      MOONPIE_TRAIN_MODELS: '/data/mp/runtime/models/train',
      MOONPIE_AVATAR_ENVS: '/data/mp/runtime/envs',
      MOONPIE_AVATAR_MODELS: '/data/mp/runtime/models/avatar-studio',
      MOONPIE_AVATAR_SRC: '/data/mp/runtime/src',
      MOONPIE_OPENJEV_HOME: '/data/mp/runtime/src/openjev',
      MOONPIE_OPENJEV_HF_HOME: '/data/mp/models/hf',
    });
    const overlay = { MOONPIE_RUNTIME: '/srv/ai/', MOONPIE_HF_HOME: '/srv/hf' };
    const fromOverlay = resolveWorkerPaths({ ...base, overlay });
    expect(fromOverlay.MOONPIE_RUNTIME).toBe('/srv/ai');
    // Defaults that name another root follow it.
    expect(fromOverlay.MOONPIE_VIDEO_SOURCE).toBe('/srv/ai/models/video-source');
    expect(resolveWorkerPaths({ ...base, overlay, env: { MOONPIE_RUNTIME: '/env/ai' } }).MOONPIE_RUNTIME).toBe('/env/ai');
    expect(resolveWorkerPaths({ ...base, overlay, env: { MOONPIE_RUNTIME: '/env/ai' }, config: { MOONPIE_RUNTIME: '/cfg/ai' } }).MOONPIE_RUNTIME).toBe('/cfg/ai');
    // Only known roots are replaced: ${ENV} and ${REPO} are the registry's own.
    expect(expandWorkerPaths({ a: ['${MOONPIE_RUNTIME}/x', '${ENV}/lib', '${NOPE}'] }, fromOverlay)).toEqual({ a: ['/srv/ai/x', '${ENV}/lib', '${NOPE}'] });
  });

  it('a fresh install (no overlay) resolves every manifest under its data directory', () => {
    const workers = mkdtempSync(join(tmpdir(), 'moonpie-workers-'));
    temps.push(workers);
    for (const file of manifestFiles()) {
      const dest = join(workers, file.slice(WORKERS.length + 1));
      mkdirSync(resolve(dest, '..'), { recursive: true });
      writeFileSync(dest, readFileSync(file));
    }
    const pool = parsePoolConfig({ workers_dir: workers, models: { image: { enabled: true }, video: { enabled: true }, avatar: { enabled: true } } });
    const config = ConfigSchema.parse({});
    const registry = buildRegistry(config, pool, { gpus: [0, 1], activated: new Set(), home: '/data/mp', env: {} });
    expect(registry.problems).toEqual([]);
    const image = registry.workers.image!;
    expect(image.cmd).toBe('/data/mp/runtime/envs/flux2-api/bin/python');
    expect(image.env.HF_HOME).toBe('/data/mp/models/hf');
    expect(image.env.MOONPIE_RUNTIME).toBe('/data/mp/runtime');
    expect(registry.workers.video!.env.VIDEO_SOURCE_DIR).toBe('/data/mp/runtime/models/video-source/wan22-vace-fun-a14b');
    expect(registry.workers.avatar!.cwd).toBe('/data/mp/runtime/src/MuseTalk');
    expect(JSON.stringify(Object.values(registry.workers).map((def) => def.manifest))).not.toContain('${MOONPIE_');
  });

  it('pool.paths in the config wins and is accepted by the schema', () => {
    const pool = parsePoolConfig({ paths: { MOONPIE_RUNTIME: '/opt/example/ai' }, models: { sound: { enabled: true } } });
    const registry = buildRegistry(ConfigSchema.parse({}), pool, { gpus: [0], activated: new Set(), home: '/data/mp', env: {} });
    expect(registry.workers.sound!.cmd).toBe('/opt/example/ai/envs/sfx/bin/python');
    expect(() => parsePoolConfig({ paths: { 'bad name': '/x' } })).toThrow();
  });

  it('copies: the worker gets the count, and VRAM, host RAM and job slots grow with it', () => {
    const build = (voice: Record<string, unknown>) =>
      buildRegistry(ConfigSchema.parse({}), parsePoolConfig({ models: { voice: { enabled: true, ...voice } } }), { gpus: [0, 1], activated: new Set(), home: '/data/mp', env: {} });
    const one = build({});
    const three = build({ copies: 3 });
    const manifest = one.workers.voice!.manifest;
    expect(manifest.copies).toMatchObject({ env: 'MOONPIE_VOICE_CHATTERBOX_ENGINES', max: 6 });
    expect(one.workers.voice!.env.MOONPIE_VOICE_CHATTERBOX_ENGINES).toBeUndefined();
    expect(three.workers.voice!.env.MOONPIE_VOICE_CHATTERBOX_ENGINES).toBe('3');
    expect(three.models.voice!.vramMb).toBe(one.models.voice!.vramMb + 2 * manifest.copies!.vram_mb_each);
    expect(three.models.voice!.hostRamMb).toBe(one.models.voice!.hostRamMb + 2 * (manifest.copies!.host_ram_mb_each ?? 0));
    expect(one.models.voice!.capacity).toBe(1);
    expect(three.models.voice!.capacity).toBe(3);
    // An explicit capacity below the copies is raised; explicit VRAM wins; the manifest's max caps the count.
    expect(build({ copies: 3, capacity: 1 }).models.voice!.capacity).toBe(3);
    expect(build({ copies: 3, vram_mb: 12345 }).models.voice!.vramMb).toBe(12345);
    expect(build({ copies: 8 }).workers.voice!.env.MOONPIE_VOICE_CHATTERBOX_ENGINES).toBe(String(manifest.copies!.max));
    // A worker without `copies` in its manifest ignores the setting.
    const sound = (entry: Record<string, unknown>) =>
      buildRegistry(ConfigSchema.parse({}), parsePoolConfig({ models: { sound: { enabled: true, ...entry } } }), { gpus: [0], activated: new Set(), home: '/data/mp', env: {} });
    expect(sound({ copies: 3 }).models.sound).toEqual(sound({}).models.sound);
    expect(sound({ copies: 3 }).workers.sound!.env).toEqual(sound({}).workers.sound!.env);
  });

  it('return_idle_s and warm_start reach the model specs (OPT-02, OPT-05); unset, nothing changes', () => {
    const config = ConfigSchema.parse({
      models: {
        default_llm: 'main',
        llm: [
          { id: 'main', type: 'llama-server', gguf: '/m/main.gguf', home: [0] },
          { id: 'big', type: 'llama-server', gguf: '/m/big.gguf', home: [0, 1], split_gpus: true, return_idle_s: 600 },
        ],
      },
    });
    const registry = buildRegistry(config, parsePoolConfig({ models: { sound: { enabled: true, warm_start: true, return_idle_s: 90 }, image: { enabled: true } } }), { gpus: [0, 1], activated: new Set(), home: '/data/mp', env: {} });
    expect(registry.models.big).toMatchObject({ exclusive: true, returnIdleS: 600 });
    expect(registry.models.main!.returnIdleS).toBeUndefined();
    expect(registry.models.sound).toMatchObject({ warmStart: true, returnIdleS: 90 });
    expect(registry.models.image!.warmStart).toBeUndefined();
    expect(registry.models.image!.returnIdleS).toBeUndefined();
  });

  it('the Python and installer copies of the defaults match this one', () => {
    const python = readFileSync(join(WORKERS, 'common', 'moonpie_worker', 'paths.py'), 'utf8');
    const installer = readFileSync(join(REPO, 'installer', 'src', 'worker-paths.ts'), 'utf8');
    for (const [name, value] of Object.entries(WORKER_PATH_DEFAULTS)) {
      expect(python, `paths.py ${name}`).toContain(`"${name}": "${value}"`);
      expect(installer, `installer ${name}`).toContain(`${name}: '${value}'`);
    }
  });

  /** Two-level directories (`/mnt/disk`) named in `before` but not in `after` that are the same directory (device and
   *  inode) as one only `after` names: a drive mounted under a new name with the old name kept as a bind-mount alias. */
  const aliasRenames = (before: string, after: string): [string, string][] => {
    const tops = (text: string): Set<string> => new Set([...text.matchAll(/"(\/[^"/]+\/[^"/]+)\//g)].map((m) => m[1]!));
    const id = (path: string): string | null => {
      try {
        const s = statSync(path);
        return `${s.dev}:${s.ino}`;
      } catch {
        return null;
      }
    };
    const was = tops(before);
    const is = tops(after);
    const pairs: [string, string][] = [];
    for (const from of was) {
      const fromId = is.has(from) ? null : id(from);
      const to = fromId ? [...is].find((candidate) => !was.has(candidate) && id(candidate) === fromId) : undefined;
      if (to) pairs.push([`${from}/`, `${to}/`]);
    }
    return pairs;
  };

  // Production equivalence: on a machine with workers/paths.local.json (an existing install), every manifest must
  // resolve to exactly what the manifest held before the placeholders existed (git commit 9ea5124; skipped when
  // the commit is not in this clone).
  const overlayFile = join(WORKERS, 'paths.local.json');
  const gitOk = existsSync(join(REPO, '.git'));
  it.runIf(existsSync(overlayFile) && gitOk)('with paths.local.json, every manifest resolves exactly as before the placeholders', () => {
    const roots = workerPathRoots(parsePoolConfig({}), WORKERS, { home: '/unused', env: {} });
    let compared = 0;
    for (const file of manifestFiles()) {
      const rel = file.slice(REPO.length + 1);
      let before: string;
      try {
        before = execFileSync('git', ['-C', REPO, 'show', `9ea5124:${rel}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      } catch {
        continue;
      }
      const old = JSON.parse(before) as Record<string, unknown>;
      const now = loadManifest(file, roots) as unknown as Record<string, unknown>;
      // installer_notes are prose for people (one note was rewritten); an op's job schema, description and result
      // metadata grow with features (the voice worker's speech controls). Everything else the server and workers
      // read (the paths above all, and every op's GPU rules) must match.
      // Deliberate changes since the placeholders went in: the voice worker's VRAM, measured on a V100 at 9.7 GB with
      // Chatterbox Multilingual loaded (it was an 8000 MiB estimate before).
      // And its scaling (2026-11-26): up to three replicas on GPUs 1-3, the pool handing each one job at a time.
      // And copies (2026-12-01): several English Chatterbox copies in one replica (pool.models.voice.copies).
      // Stable Audio 3's public length cap went from 30 to its engine's own 47 s (2026-11-28; engine.max_seconds and
      // the note that explains it).
      // The image worker makes several variations in one pass on request (OPT-F04, 2026-12-01: `batch`).
      // Recast (2026-12-02): the cut-out worker also draws pose skeletons (`video_prep`: two DWPose models, more VRAM).
      const changed: Record<string, string[]> = {
        'workers/image/manifest.json': ['batch'],
        'workers/cutout/manifest.json': ['downloads', 'vram_mb', 'vram_note', 'model_paths', 'ops', 'spawn'],
        // and the video worker runs on four GPUs too and has the `recast` op.
        'workers/video/manifest.json': ['description', 'gpus_per_replica_max', 'ops', 'spawn'],
        'workers/voice/manifest.json': ['vram_mb', 'vram_mb_note', 'eligible_gpus_default', 'max_replicas', 'pool_capacity', 'copies'],
        'workers/sound-sa3/manifest.json': ['engine_max_seconds_note'],
      };
      // Security audit (2026-11-28): workers whose weights are cached load them offline (HF_HUB_OFFLINE in spawn.env),
      // and the notes saying so were reworded. Notes anywhere are prose for people.
      const dropNotes = (v: unknown): void => {
        if (Array.isArray(v)) v.forEach(dropNotes);
        else if (v && typeof v === 'object') {
          delete (v as Record<string, unknown>).note;
          Object.values(v).forEach(dropNotes);
        }
      };
      dropNotes(old);
      dropNotes(now);
      // SEC-15 (2026-12-01): the video worker's pair mode keeps gloo and NCCL on loopback.
      for (const manifest of [old, now]) {
        const env = (manifest.spawn as { env?: Record<string, unknown> } | undefined)?.env;
        if (env) for (const name of ['HF_HUB_OFFLINE', 'GLOO_SOCKET_IFNAME', 'NCCL_SOCKET_IFNAME']) delete env[name];
      }
      if (rel === 'workers/sound-sa3/manifest.json') {
        delete (old.engine as Record<string, unknown> | undefined)?.max_seconds;
        delete (now.engine as Record<string, unknown> | undefined)?.max_seconds;
      }
      for (const key of ['installer_notes', ...(changed[rel] ?? [])]) {
        delete old[key];
        delete now[key];
      }
      // Ops added since (2026-11-29: voice profiles' check_sample, CPU only): the ops that existed must still match.
      // And 2026-12-16: the image worker's ascii op (photorealistic ASCII art, CPU only).
      const addedOps: Record<string, string[]> = { 'workers/voice/manifest.json': ['check_sample'], 'workers/image/manifest.json': ['ascii'] };
      for (const op of addedOps[rel] ?? []) delete (now.ops as Record<string, unknown> | undefined)?.[op];
      for (const manifest of [old, now]) {
        for (const op of Object.values((manifest.ops ?? {}) as Record<string, Record<string, unknown>>)) {
          delete op.job_schema;
          delete op.description;
          delete op.result_metadata;
        }
      }
      // Drives renamed on the install since then, with the old path kept as an alias of the new one (a bind mount):
      // compare the old manifest with the new mount names.
      const renamed = aliasRenames(JSON.stringify(old), JSON.stringify(now));
      const oldRenamed = JSON.parse(renamed.reduce((text, [from, to]) => text.split(from).join(to), JSON.stringify(old))) as Record<string, unknown>;
      expect(now, rel).toEqual(oldRenamed);
      compared += 1;
    }
    if (compared > 0) expect(compared).toBeGreaterThanOrEqual(9);
  });
});
