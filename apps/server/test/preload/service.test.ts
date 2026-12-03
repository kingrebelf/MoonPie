import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigSchema, ManagedLlmModelSchema, type Config } from '@moonpie/shared';
import { buildLlamaCommand } from '../../src/llm/command.js';
import { modelFilesOnDisk, preloadModels } from '../../src/preload/models.js';
import { PinStore, preloadedPath, setActivePinStore } from '../../src/preload/pins.js';
import { PreloadService, effectiveMode, readPreloadConfig, type PreloadHost } from '../../src/preload/service.js';
import type { MemInfo } from '../../src/preload/system.js';

const MiB = 2 ** 20;

interface Fake {
  host: PreloadHost;
  config: Config;
  replicas: ReturnType<PreloadHost['replicas']>;
  waiting: string[];
  audits: string[];
  scheduled: number;
}

let root: string;
let mem: MemInfo;
const cached = new Map<string, number>();

function file(name: string, mb: number): string {
  const path = join(root, 'disk', name);
  mkdirSync(join(root, 'disk'), { recursive: true });
  writeFileSync(path, Buffer.alloc(mb * MiB, 1));
  return path;
}

function fakeHost(preload: Record<string, unknown>): Fake {
  const big = file('big.gguf', 6);
  const mmproj = file('big-mmproj.gguf', 1);
  const small = file('small.gguf', 3);
  const weights = file('gen.safetensors', 4);
  const config = ConfigSchema.parse({
    models: {
      default_llm: 'big',
      llm: [
        ManagedLlmModelSchema.parse({ id: 'big', type: 'llama-server', gguf: big, mmproj, home: [0] }),
        ManagedLlmModelSchema.parse({ id: 'small', type: 'llama-server', gguf: small, home: [0] }),
      ],
    },
  }) as Config & { preload: Record<string, unknown> };
  (config as unknown as { preload: unknown }).preload = { start_delay_s: 0, pin: { dir: join(root, 'shm', 'moonpie-preload') }, throttle: { pause_ms: 0, mb_per_s: 1000 }, floor: { min_free_mb: 1000, min_free_pct: 0 }, ...preload };
  const fake: Fake = {
    config,
    replicas: [],
    waiting: [],
    audits: [],
    scheduled: 0,
    host: undefined as unknown as PreloadHost,
  };
  fake.host = {
    config: () => fake.config,
    models: (cfg) => preloadModels(fake.config, cfg, [{ id: 'image', kind: 'image', title: 'Image', home: true, manifest: { model_paths: [weights, '/nope/x.safetensors', join(root, 'disk')] } }]),
    spec: (id) => ({ big: { hostRamMb: 2000, hostRamGrowMb: 1000 }, small: { hostRamMb: 1000 }, image: { hostRamMb: 8000 } } as Record<string, { hostRamMb: number; hostRamGrowMb?: number }>)[id],
    replicas: () => fake.replicas,
    waitingForRam: () => fake.waiting,
    reserveMb: () => 500,
    schedule: () => void fake.scheduled++,
    patchConfig: (patch) => {
      const current = (fake.config as unknown as { preload: Record<string, unknown> }).preload;
      (fake.config as unknown as { preload: Record<string, unknown> }).preload = { ...current, ...patch };
    },
    audit: (action, target) => void fake.audits.push(`${action}:${target}`),
    log: { info: () => undefined, warn: () => undefined },
  };
  return fake;
}

function service(fake: Fake, dropped: string[] = []): PreloadService {
  return new PreloadService(fake.host, {
    dropCache: async (path) => {
      dropped.push(path);
      return true;
    },
    stateFile: join(root, 'preload.json'),
    meminfo: () => mem,
    psi: () => ({ some_avg10: 0, full_avg10: 0 }),
    ramFs: () => ({ ok: true, freeMb: 100_000, sizeMb: 100_000 }),
    disk: () => ({ device: 'sdx', mount: '/', fstype: 'ext4', rotational: true }),
    probe: async (files) => new Map(files.map((path) => [path, cached.get(path) ?? 0])),
  });
}

async function settle(svc: PreloadService): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const status = await svc.status();
    if (status.models.every((model) => !['queued', 'warming', 'pinning'].includes(model.state))) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('preload did not settle');
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'preload-svc-'));
  mem = { totalMb: 64_000, availableMb: 50_000, freeMb: 30_000, cachedMb: 10_000, shmemMb: 0 };
  cached.clear();
});
afterEach(() => {
  setActivePinStore(null);
  rmSync(root, { recursive: true, force: true });
});

describe('models and modes', () => {
  it('derives files: gguf + mmproj for LLMs, the existing weight files of a manifest (no directories) for generators', async () => {
    const fake = fakeHost({});
    const defs = fake.host.models(readPreloadConfig((fake.config as unknown as { preload: unknown }).preload));
    expect(defs.map((def) => [def.id, def.files.length, def.pinSupported])).toEqual([['big', 2, true], ['small', 1, true], ['image', 1, false]]);
  });
  it('resolves default, off when disabled, and warm instead of pin where pin is not possible', () => {
    const cfg = readPreloadConfig({ default_mode: 'pin', models: { small: { mode: 'off' } } });
    expect(effectiveMode(cfg, { id: 'big', pinSupported: true })).toEqual({ setting: 'default', mode: 'pin' });
    expect(effectiveMode(cfg, { id: 'small', pinSupported: true })).toEqual({ setting: 'off', mode: 'off' });
    expect(effectiveMode(cfg, { id: 'image', pinSupported: false }).mode).toBe('warm');
    expect(effectiveMode(readPreloadConfig({ enabled: false, default_mode: 'pin' }), { id: 'big', pinSupported: true }).mode).toBe('off');
  });
});

describe('pinned copies: path mapping and fallback', () => {
  it('pins an LLM into the RAM directory, and llama-server is started from the copy until the disk file changes', async () => {
    const fake = fakeHost({ models: { big: { mode: 'pin' } } });
    const svc = service(fake);
    svc.start();
    await svc.reconcile('test');
    await settle(svc);
    const status = await svc.status();
    const big = status.models.find((model) => model.id === 'big');
    expect(big?.pinned).toBe(true);
    expect(big?.cached_pct).toBe(100);
    expect(big?.files.every((f) => f.pinned_path?.startsWith(join(root, 'shm', 'moonpie-preload', 'big')))).toBe(true);
    expect(status.ram.pinned_mb).toBe(7);
    expect(fake.audits).toContain('preload.pin:big');

    const model = fake.config.models.llm[0] as Parameters<typeof buildLlamaCommand>[0];
    const command = buildLlamaCommand(model, { port: 9000, gpu: 0, defaultBinary: 'llama-server' });
    const m = command.args[command.args.indexOf('-m') + 1] as string;
    expect(m).toBe(big?.files[0]?.pinned_path);
    expect(readFileSync(m).equals(readFileSync(model.gguf))).toBe(true);
    expect(command.args[command.args.indexOf('--mmproj') + 1]).toBe(big?.files[1]?.pinned_path);

    // The disk file changes: the copy is stale and the disk path is used again.
    utimesSync(model.gguf, new Date(), new Date(Date.now() + 5000));
    expect(preloadedPath(model.gguf)).toBe(model.gguf);
    // A missing copy also falls back.
    const mm = model.mmproj as string;
    rmSync(big?.files[1]?.pinned_path as string);
    expect(preloadedPath(mm)).toBe(mm);
    await svc.stop();
    // Stopped: no store, disk paths.
    expect(preloadedPath(mm)).toBe(mm);
  });

  it('cleans up stale copies and stray files at start, and keeps current ones', async () => {
    const fake = fakeHost({ models: { big: { mode: 'pin' } } });
    const svc = service(fake);
    svc.start();
    await svc.reconcile('test');
    await settle(svc);
    await svc.stop();
    const dir = join(root, 'shm', 'moonpie-preload');
    writeFileSync(join(dir, 'big', 'leftover.partial'), 'x');
    writeFileSync(join(dir, 'junk'), 'x');
    // big is no longer pinned: its copies go at the next start.
    (fake.config as unknown as { preload: { models: unknown } }).preload.models = { big: { mode: 'warm' } };
    const again = service(fake);
    again.start();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(existsSync(join(dir, 'junk'))).toBe(false);
    expect(existsSync(join(dir, 'big'))).toBe(false);
    expect(new PinStore(dir).entries()).toEqual([]);
    await again.stop();
  });

  it('does not pin what does not fit the budget: it keeps the model warm and says why', async () => {
    // 64 GB in all, 1.5 GB available, floor 1 GB: 0.5 GB would be left, but 1 GB is kept for a process that may start.
    const fake = fakeHost({ models: { big: { mode: 'pin' } }, process_headroom_mb: 1000 });
    mem = { totalMb: 64_000, availableMb: 1_505, freeMb: 1000, cachedMb: 0, shmemMb: 0 };
    const svc = service(fake);
    svc.run('big', 'test');
    await settle(svc);
    const status = await svc.status();
    expect(status.models.find((m) => m.id === 'big')?.pinned).toBe(false);
    expect(status.events.some((e) => /does not fit the pin budget/.test(e.message))).toBe(true);
  });
});

describe('warm mode', () => {
  it('reads the files of a warm model, records progress, and leaves models that are cached alone', async () => {
    const fake = fakeHost({ default_mode: 'warm' });
    const svc = service(fake);
    const defs = fake.host.models(readPreloadConfig((fake.config as unknown as { preload: unknown }).preload));
    const small = defs.find((d) => d.id === 'small')?.files[0] as string;
    cached.set(small, 3 * MiB); // fully cached already
    await svc.reconcile('test');
    await settle(svc);
    const status = await svc.status();
    expect(status.models.find((m) => m.id === 'big')?.last_warmed_at).not.toBeNull();
    expect(status.models.find((m) => m.id === 'image')?.last_warmed_at).not.toBeNull();
    expect(status.models.find((m) => m.id === 'small')?.last_warmed_at).toBeNull();
    expect(fake.audits.filter((a) => a.startsWith('preload.warm')).sort()).toEqual(['preload.warm:big', 'preload.warm:image']);
  });

  it('does not start a file that would take RAM below the floor', async () => {
    const fake = fakeHost({ default_mode: 'warm' });
    mem = { totalMb: 64_000, availableMb: 1_003, freeMb: 900, cachedMb: 0, shmemMb: 0 };
    const svc = service(fake);
    svc.run('big', 'test');
    await settle(svc);
    const status = await svc.status();
    expect(status.models.find((m) => m.id === 'big')?.state).toBe('paused');
    expect(status.paused_reason).toMatch(/floor/);
  });

  it('skips automatic passes while a model that runs from RAM is loaded, and warms again once it is gone', async () => {
    const fake = fakeHost({ default_mode: 'warm' });
    // image needs 8000 MiB of host RAM: a quarter of 32 GB makes it a model that runs from the page cache.
    mem = { totalMb: 32_000, availableMb: 25_000, freeMb: 20_000, cachedMb: 5_000, shmemMb: 0 };
    fake.replicas = [{ id: 'image@cpu', model: 'image', state: 'ready', pid: 1, lastUsedAt: null }];
    const svc = service(fake);
    await svc.reconcile('periodic check');
    await settle(svc);
    let status = await svc.status();
    expect(status.models.every((m) => m.last_warmed_at === null)).toBe(true);
    expect(status.paused_reason).toMatch(/image is running from RAM/);
    // Once it unloads, the next pass warms as before.
    fake.replicas = [];
    await svc.reconcile('periodic check');
    await settle(svc);
    status = await svc.status();
    expect(status.models.find((m) => m.id === 'big')?.last_warmed_at).not.toBeNull();
    expect(status.paused_reason).toBeNull();
  });

  it('resume_after_heavy_s: after the model that runs from RAM unloads, automatic passes wait, then resume (OPT-03)', async () => {
    let now = 10_000;
    const fake = fakeHost({ default_mode: 'warm', resume_after_heavy_s: 900 });
    mem = { totalMb: 32_000, availableMb: 25_000, freeMb: 20_000, cachedMb: 5_000, shmemMb: 0 };
    fake.replicas = [{ id: 'image@cpu', model: 'image', state: 'ready', pid: 1, lastUsedAt: null }];
    const svc = new PreloadService(fake.host, {
      dropCache: async () => true,
      stateFile: join(root, 'preload.json'),
      meminfo: () => mem,
      psi: () => ({ some_avg10: 0, full_avg10: 0 }),
      ramFs: () => ({ ok: true, freeMb: 100_000, sizeMb: 100_000 }),
      disk: () => ({ device: 'sdx', mount: '/', fstype: 'ext4', rotational: true }),
      probe: async (files) => new Map(files.map((path) => [path, cached.get(path) ?? 0])),
      now: () => now,
    });
    await svc.relieve();
    // It unloads: the next automatic pass is held back, and says why.
    fake.replicas = [];
    await svc.relieve();
    now += 300;
    await svc.reconcile('periodic check');
    await settle(svc);
    let status = await svc.status();
    expect(status.models.every((m) => m.last_warmed_at === null)).toBe(true);
    expect(status.paused_reason).toMatch(/image ran from RAM until recently; automatic warming waits 900 s/);
    // Asking by hand still warms.
    expect(svc.run('small', 'on demand (settings)')).toBe(true);
    await settle(svc);
    expect((await svc.status()).models.find((m) => m.id === 'small')?.last_warmed_at).not.toBeNull();
    // After the wait, the next pass warms as before.
    now += 601;
    await svc.reconcile('periodic check');
    await settle(svc);
    status = await svc.status();
    expect(status.models.find((m) => m.id === 'big')?.last_warmed_at).not.toBeNull();
    expect(status.paused_reason).toBeNull();
  });

  it('resume_after_heavy_s: a model the pool holds back for host RAM ends the wait at once; 0 (the default) never waits', async () => {
    const fake = fakeHost({ default_mode: 'warm', resume_after_heavy_s: 900 });
    mem = { totalMb: 32_000, availableMb: 25_000, freeMb: 20_000, cachedMb: 5_000, shmemMb: 0 };
    fake.replicas = [{ id: 'image@cpu', model: 'image', state: 'ready', pid: 1, lastUsedAt: null }];
    const svc = service(fake);
    await svc.reconcile('periodic check');
    fake.replicas = [];
    fake.waiting = ['big'];
    await svc.reconcile('periodic check');
    await settle(svc);
    expect((await svc.status()).models.find((m) => m.id === 'big')?.last_warmed_at).not.toBeNull();
    expect(readPreloadConfig({}).resume_after_heavy_s).toBe(0);
  });

  it('a model below the share does not hold warming back', async () => {
    const fake = fakeHost({ default_mode: 'warm' });
    fake.replicas = [{ id: 'big@0', model: 'big', state: 'ready', pid: 1, lastUsedAt: null }];
    const svc = service(fake);
    await svc.reconcile('periodic check');
    await settle(svc);
    expect((await svc.status()).models.find((m) => m.id === 'image')?.last_warmed_at).not.toBeNull();
  });

  it('when a model that runs from RAM appears, releases the page cache of other models, never its own files', async () => {
    const fake = fakeHost({ default_mode: 'warm' });
    // small shares big's GGUF through a hard link: releasing it would release big's pages too.
    const shared = join(root, 'disk', 'small-link.gguf');
    linkSync((fake.config.models.llm[0] as { gguf: string }).gguf, shared);
    (fake.config.models.llm[1] as { gguf: string }).gguf = shared;
    mem = { totalMb: 8_000, availableMb: 6_000, freeMb: 2_000, cachedMb: 4_000, shmemMb: 0 };
    const dropped: string[] = [];
    const svc = service(fake, dropped);
    fake.replicas = [{ id: 'big@0', model: 'big', state: 'loading', pid: 1, lastUsedAt: null }];
    await svc.relieve();
    expect(dropped.map((path) => path.split('/').pop())).toEqual(['gen.safetensors']);
    expect(JSON.stringify(await svc.status())).toMatch(/big runs from RAM/);
    // Once per appearance: the next tick does nothing, and it starts again after the model is gone.
    await svc.relieve();
    expect(dropped).toHaveLength(1);
    fake.replicas = [];
    await svc.relieve();
    fake.replicas = [{ id: 'big@0', model: 'big', state: 'ready', pid: 1, lastUsedAt: null }];
    await svc.relieve();
    expect(dropped).toHaveLength(2);
  });

  it('can be cancelled', async () => {
    const fake = fakeHost({ default_mode: 'warm', throttle: { mb_per_s: 1, pause_ms: 0, chunk_mb: 1 } });
    const svc = service(fake);
    svc.run('big', 'test');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(svc.cancel('big')).toBe(true);
    await settle(svc);
    expect((await svc.status()).models.find((m) => m.id === 'big')?.state).toBe('cancelled');
  });
});

describe('when RAM gets tight', () => {
  it('releases the lowest-priority pinned copy when the pool holds a model back for host RAM, never a loading one', async () => {
    const fake = fakeHost({ models: { big: { mode: 'pin' }, small: { mode: 'pin' } }, order: ['big', 'small'] });
    const svc = service(fake);
    await svc.reconcile('test');
    await settle(svc);
    expect((await svc.status()).models.filter((m) => m.pinned).map((m) => m.id).sort()).toEqual(['big', 'small']);

    // The image worker needs 8000 MiB + 500 reserve; only 8000 available: short by 500.
    mem = { ...mem, availableMb: 8_000 };
    fake.waiting = ['image'];
    fake.replicas = [{ id: 'small@gpu0', model: 'small', state: 'loading', pid: null, lastUsedAt: null }];
    expect(await svc.relieve()).toEqual(['big']); // small is loading: protected; big goes although it ranks higher
    fake.replicas = [];
    expect(await svc.relieve()).toEqual(['small']);
    expect(fake.scheduled).toBe(2);
    expect(fake.audits.filter((a) => a.startsWith('preload.release'))).toEqual(['preload.release:big', 'preload.release:small']);
    // Released copies are not pinned again right away (they are kept warm meanwhile, which costs no reserved RAM).
    await svc.reconcile('test');
    await settle(svc);
    expect((await svc.status()).models.some((m) => m.pinned)).toBe(false);
  });

  it('does nothing with when_tight: keep, or when nothing is short', async () => {
    const fake = fakeHost({ models: { big: { mode: 'pin' } } });
    const svc = service(fake);
    await svc.reconcile('test');
    await settle(svc);
    fake.waiting = ['image'];
    expect(await svc.relieve()).toEqual([]); // 50 GB available: the image worker fits, nothing is short
    mem = { ...mem, availableMb: 500 };
    fake.waiting = [];
    (fake.config as unknown as { preload: { pin: unknown } }).preload.pin = { dir: join(root, 'shm', 'moonpie-preload'), when_tight: 'keep' };
    expect(await svc.relieve()).toEqual([]);
  });
});

describe('plan and load times', () => {
  it('plans pin for the LLMs and warm for the generator, by priority', async () => {
    const fake = fakeHost({});
    const plan = await service(fake).plan();
    expect(plan.entries.map((e) => [e.id, e.proposed])).toEqual([['big', 'pin'], ['small', 'pin'], ['image', 'warm']]);
  });
  it('records a load with the share of its files that was in RAM when it began', async () => {
    const fake = fakeHost({});
    const svc = service(fake);
    const defs = fake.host.models(readPreloadConfig({}));
    for (const path of defs.find((d) => d.id === 'small')?.files ?? []) cached.set(path, 3 * MiB);
    await svc.status();
    svc.onReplica({ id: 'small@gpu0', model: 'small', state: 'loading' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    svc.onReplica({ id: 'small@gpu0', model: 'small', state: 'ready' });
    const status = await svc.status();
    expect(status.load_times[0]).toMatchObject({ model: 'small', source: 'warm', cached_pct: 100, ok: true });
    svc.flushState();
    expect(JSON.parse(readFileSync(join(root, 'preload.json'), 'utf8')).load_times).toHaveLength(1);
  });
});

describe('files a model reads', () => {
  it('lists split GGUF shards and --ple/--shard files', () => {
    const config = ConfigSchema.parse({
      models: {
        llm: [
          ManagedLlmModelSchema.parse({ id: 'ds', type: 'llama-server', gguf: '/m/DS-00001-of-00003.gguf', home: [0], extra_args: ['-ub', '256', '--ple', '/e/table.gguf_file', '--shard=/x/a.gguf,/x/b.gguf'] }),
        ],
      },
    });
    expect(modelFilesOnDisk(config, 'ds', ['/m/DS-00001-of-00003.gguf']).sort()).toEqual(
      ['/e/table.gguf_file', '/m/DS-00001-of-00003.gguf', '/m/DS-00002-of-00003.gguf', '/m/DS-00003-of-00003.gguf', '/x/a.gguf', '/x/b.gguf'].sort(),
    );
    expect(modelFilesOnDisk(config, 'nope', ['/a'])).toEqual(['/a']);
  });
});
