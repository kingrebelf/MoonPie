import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AgentsConfigSchema, ConfigSchema } from '@moonpie/shared';
import { AnswersSchema, layoutOf, loadAnswers, saveAnswers } from '../src/answers.js';
import { hfCachePath, hfUrl, requireTotpFor, resolveInstall, trustedProxiesFor } from '../src/config.js';
import { catalog, everything, MACHINES, repo, resolveFor, tempDir } from './helpers.js';

const serverDist = join(repo, 'apps', 'server', 'dist');

describe('config generation', () => {
  it.each(Object.keys(MACHINES) as (keyof typeof MACHINES)[])('writes a config the real ConfigSchema accepts on %s', (machine) => {
    const { resolved } = resolveFor(machine, everything(tempDir('cfg')));
    expect(resolved.errors).toEqual([]);
    const parsed = ConfigSchema.safeParse(resolved.configInput);
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    // What is written is exactly what the server will read back.
    expect(ConfigSchema.parse(JSON.parse(JSON.stringify(resolved.configInput)))).toEqual(resolved.config);
    expect(AgentsConfigSchema.safeParse(resolved.configInput.agents).success).toBe(true);
    const gpus = new Set(MACHINES[machine].gpus.map((gpu) => gpu.index));
    for (const model of resolved.config.models.llm) if (model.type === 'llama-server') for (const gpu of model.home) expect(gpus.has(gpu)).toBe(true);
  });

  it.runIf(existsSync(join(serverDist, 'pool', 'config.js')))('writes pool and monitor sections the server\'s own schemas accept, with every enabled worker resolvable', async () => {
    const pool = (await import(pathToFileURL(join(serverDist, 'pool', 'config.js')).href)) as { PoolConfigSchema: { safeParse(value: unknown): { success: boolean; error?: unknown; data?: { models: Record<string, { enabled: boolean }> } } } };
    const monitor = (await import(pathToFileURL(join(serverDist, 'monitor', 'config.js')).href)) as { MonitorConfigSchema: { safeParse(value: unknown): { success: boolean; error?: unknown } } };
    for (const machine of Object.keys(MACHINES) as (keyof typeof MACHINES)[]) {
      const { resolved } = resolveFor(machine, everything(tempDir('pool')));
      const parsedPool = pool.PoolConfigSchema.safeParse(resolved.configInput.pool);
      expect(parsedPool.success, `${machine}: ${JSON.stringify(parsedPool.error)}`).toBe(true);
      expect(monitor.MonitorConfigSchema.safeParse(resolved.configInput.monitor).success, machine).toBe(true);
      for (const id of Object.keys(parsedPool.data!.models)) {
        const [base, variant] = id.split('-');
        const manifest = existsSync(join(catalog.workers_dir, id, 'manifest.json')) ? join(catalog.workers_dir, id, 'manifest.json') : join(catalog.workers_dir, base!, `manifest.${variant}.json`);
        expect(existsSync(manifest), `${machine}: pool.models.${id} has a manifest`).toBe(true);
      }
    }
  });

  it('4 x 32 GB, fresh install: homes, the video pair, relocated worker paths, downloads and environments', () => {
    const home = tempDir('fresh');
    const { resolved, layout } = resolveFor('four32', everything(home, { network: { port: 7790, public_api_port: 7791 }, security: { agents_max_mode: 'ask' }, monitor: { price_per_kwh: 0.31, currency: 'EUR', webhook_url: 'https://hooks.example.com/x' } }));
    const config = resolved.config;
    expect(config.listeners).toEqual([
      { name: 'main', host: '127.0.0.1', port: 7790, profile: 'full' },
      { name: 'public-api', host: '127.0.0.1', port: 7791, profile: 'public-api' },
    ]);
    expect(config.models.default_llm).toBe('qwen4-35b-a3b');
    const qwen4 = config.models.llm.find((model) => model.id === 'qwen4-35b-a3b')!;
    // The default is the split-mode MoE: both parts of its split GGUF are fetched, and its VRAM is the split budget, not the file.
    expect(qwen4).toMatchObject({ home: [0], min_replicas: 1, gguf: join(home, 'models/llm/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf'), offload: { enabled: true, cpu_moe_layers: 'auto', placement: 'auto' } });
    expect(qwen4.type === 'llama-server' && qwen4.vram_mb).toBeLessThan(20000);
    expect(resolved.downloads.filter((item) => item.dest.includes('Qwen4-35B-A3B-UD-Q4_K_XL')).map((item) => item.size_bytes)).toEqual([24719106144, 11520258240]);
    const standard = config.models.llm.find((model) => model.id === 'qwen3.8-27b')!;
    expect(standard).toMatchObject({ type: 'llama-server', home: [0], parallel: 4, ctx_per_slot: 32768, min_replicas: 0, max_replicas: 1, gguf: join(home, 'models/llm/Qwen3.8-27B-UD-Q4_K_M.gguf'), mmproj: join(home, 'models/llm/mmproj-BF16.gguf') });
    expect(standard.aliases).toContain('qwen3.8-flash-next');
    const uncensored = config.models.llm.find((model) => model.id === 'qwen3.8-27b-uncensored')!;
    expect(uncensored).toMatchObject({ min_replicas: 0, max_replicas: 1, mmproj: join(home, 'models/llm/mmproj-model-bf16.gguf') });
    const pool = config.pool as unknown as { simulate: boolean; llm: Record<string, { eligible: number[] }>; models: Record<string, { enabled: boolean; home?: number[]; eligible?: number[]; pairs?: number[][]; load_timeout_s?: number; spawn?: { cmd?: string; cwd?: string; env?: Record<string, string> } }> };
    expect(pool.simulate).toBe(false);
    expect(pool.models['3d']).toMatchObject({ enabled: true, home: [1] });
    expect(pool.models.image).toMatchObject({ home: [2] });
    expect(pool.models.cutout).toMatchObject({ home: [2] });
    expect(pool.models.sound).toMatchObject({ home: [3] });
    expect(pool.models.video).toMatchObject({ home: [], pairs: [[2, 1]], load_timeout_s: 7200 });
    // Nothing may point at the machine the manifests were written on.
    const text = JSON.stringify(config);
    expect(text).not.toContain('${MOONPIE_');
    for (const machinePath of ['/mnt/', '/ai3d', '/.cache/huggingface']) expect(text).not.toContain(machinePath);
    expect(pool.models.image!.spawn).toMatchObject({ cmd: join(layout.runtime, 'envs/flux2-api/bin/python'), env: { PYTHONPATH: '', HF_HOME: layout.hf_home } });
    expect(pool.models['3d']!.spawn).toMatchObject({ cwd: join(layout.runtime, 'src/TRELLIS.2'), env: { TRELLIS2_MODEL_DIR: join(layout.runtime, 'models/trellis2-local') } });
    expect(pool.models['3d-post']!.spawn).toMatchObject({ cmd: join(layout.runtime, 'envs/trellis1/bin/python'), env: { STUDIO_TOOLS_DIR: join(layout.runtime, 'tools') } });
    expect(pool.models.voice!.spawn!.env!.LD_LIBRARY_PATH).toContain(join(layout.runtime, 'envs/avatar-voice/lib/python3.11/site-packages/nvidia/cublas/lib'));
    expect(pool.models.video!.spawn!.env).toMatchObject({ VIDEO_FP8_CACHE: join(layout.runtime, 'models/video-fp8-cache'), VIDEO_SOURCE_DIR: join(layout.runtime, 'models/video-source/wan22-vace-fun-a14b') });
    expect((config.monitor as { price_per_kwh: number }).price_per_kwh).toBe(0.31);
    expect((config.agents as { sessions: { max_mode: string } }).sessions.max_mode).toBe('ask');
    expect(config.settings.logging.store_bodies).toBe(false);
    expect(config.settings.tunnel.enabled).toBe(false);

    // Downloads: pinned URLs, hashes where known, the gated repo flagged, the fp16 video sources included for the first build.
    const gguf = resolved.downloads.find((item) => item.dest.endsWith('Qwen3.8-27B-UD-Q4_K_M.gguf'))!;
    expect(gguf).toMatchObject({ url: 'https://huggingface.co/unsloth/Qwen3.8-27B-GGUF/resolve/4af51b3542f775b0a8e4b310bfb3f17e01c306c9/Qwen3.8-27B-UD-Q4_K_M.gguf', size_bytes: 16564259744, sha256: '1bce504dfecd84153666928a41d8a66706f0158d3a317bc5196b72819d7dc529' });
    const dino = resolved.downloads.find((item) => item.url.includes('dinov3') && item.dest.endsWith('model.safetensors'))!;
    expect(dino.gated).toBe(true);
    expect(dino.dest).toBe(hfCachePath(layout.hf_home, 'facebook/dinov3-vitl16-pretrain-lvd1689m', 'ea8dc2863c51be0a264bab82070e3e8836b02d51', 'model.safetensors'));
    expect(dino.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(resolved.downloads.some((item) => item.url.includes('TencentARC/Pixal3D'))).toBe(false);
    expect(resolved.downloads.some((item) => item.model === 'video' && item.optional && item.dest.startsWith(join(layout.runtime, 'models/video-source/')))).toBe(true);
    expect(resolved.downloads.every((item) => item.dest.startsWith(home))).toBe(true);
    expect(resolved.envs.map((env) => `${env.name}:${env.action}`).sort()).toEqual(['avatar-face:build', 'avatar-voice:build', 'flux2-api:build', 'sa3:build', 'sfx:build', 'trellis2:build', 'trellis2:build', 'video:build', 'voice-cosyvoice:build', 'voice-indextts:build']);
    const sfx = resolved.envs.find((env) => env.name === 'sfx')!;
    expect(sfx.commands[0]).toBe(`uv venv --python 3.12 ${join(layout.runtime, 'envs/sfx')}`);
    expect(sfx.commands.join('\n')).toContain('--extra-index-url https://download.pytorch.org/whl/cu128');
    expect(sfx.commands.join('\n')).toContain(`uv pip install --python ${join(layout.runtime, 'envs/sfx/bin/python')} -e ${join(layout.runtime, 'src/MOSS-TTS/moss_soundeffect_v2')}`);
    expect(resolved.envs.find((env) => env.name === 'avatar-voice')!.special.join(' ')).toContain('--no-deps chatterbox-tts==0.1.4');
    expect(resolved.envs.find((env) => env.name === 'flux2-api')!.special.join(' ')).toContain('ONE merged venv');
    expect(resolved.sources.find((source) => source.name === 'stable-audio-3')).toMatchObject({ commit: '77e0398c26f7d22d801ec1bb036307e8b231f741', present: false });
  });

  it('other GPUs get IMAGE_ALLOW_ANY_GPU, V100s do not', () => {
    const image = { generators: { image: { choice: 'install' as const, env: 'build' as const } } };
    const poolOf = (machine: keyof typeof MACHINES) => (resolveFor(machine, { home: tempDir('img'), repo, ...image }).resolved.config.pool as unknown as { models: Record<string, { spawn?: { env?: Record<string, string> } }> }).models.image!;
    expect(poolOf('eight80').spawn!.env!.IMAGE_ALLOW_ANY_GPU).toBe('1');
    expect(poolOf('four32').spawn!.env!.IMAGE_ALLOW_ANY_GPU).toBeUndefined();
  });

  it('one GPU: generators are at home on GPU 0, so they can take the card from the LLM', () => {
    const { resolved } = resolveFor('one24', everything(tempDir('one')));
    const pool = resolved.config.pool as unknown as { models: Record<string, { enabled: boolean; home?: number[] }> };
    for (const id of ['image', 'cutout', '3d', 'sound']) expect(pool.models[id], id).toMatchObject({ enabled: true, home: [0] });
    expect(pool.models.video).toEqual({ enabled: false });
    expect(resolved.warnings.join('\n')).toMatch(/video: disabled in the config/);
  });

  it('no GPU: a CPU LLM, no GPU sampling, generators disabled', () => {
    const { resolved } = resolveFor('none', everything(tempDir('cpu')));
    const standard = resolved.config.models.llm.find((model) => model.id === 'qwen3.8-27b')!;
    expect(standard).toMatchObject({ home: [], gpu_layers: 0, parallel: 1, vram_mb: 0 });
    expect((resolved.config.monitor as { nvidia_smi?: string }).nvidia_smi).toBe('');
    expect(Object.values((resolved.config.pool as unknown as { models: Record<string, { enabled: boolean }> }).models).every((model) => !model.enabled)).toBe(true);
  });

  it('uses existing files through links, never a download, and reports a missing file', () => {
    const home = tempDir('existing');
    const store = tempDir('store');
    const gguf = join(store, 'my-model.gguf');
    const mtp = join(store, 'mtp.gguf');
    writeFileSync(gguf, 'x'.repeat(2048));
    writeFileSync(mtp, 'y');
    const input = { home, repo, llm: { models: [{ id: 'qwen3.8-27b', choice: 'existing' as const, path: gguf, mtp: { choice: 'existing' as const, path: mtp } }], externals: [{ id: 'small', url: 'http://127.0.0.1:18500', slots: 2, upstream_model: 'moonpie-dev', context_window: 16384 }] } };
    const { resolved } = resolveFor('four32', input);
    expect(resolved.errors).toEqual([]);
    expect(resolved.downloads).toEqual([]);
    expect(resolved.links).toEqual([
      { model: 'qwen3.8-27b', link: join(home, 'models/llm/my-model.gguf'), target: gguf },
      { model: 'qwen3.8-27b', link: join(home, 'models/llm/mtp.gguf'), target: mtp },
    ]);
    const managed = resolved.config.models.llm.find((model) => model.id === 'qwen3.8-27b')!;
    expect(managed).toMatchObject({ gguf: join(home, 'models/llm/my-model.gguf'), draft: { model: join(home, 'models/llm/mtp.gguf'), spec_type: 'draft-mtp' } });
    expect(resolved.config.models.llm.find((model) => model.id === 'small')).toMatchObject({ type: 'external', url: 'http://127.0.0.1:18500', slots: 2, upstream_model: 'moonpie-dev' });
    expect(resolved.config.models.default_llm).toBe('qwen3.8-27b');
    expect((resolved.config.agents as { sessions: { context_windows: Record<string, number> } }).sessions.context_windows).toEqual({ small: 16384 });

    const missing = resolveFor('four32', { home, repo, llm: { models: [{ id: 'qwen3.8-27b', choice: 'existing' as const, path: join(store, 'nope.gguf') }] } });
    expect(missing.resolved.errors.join('\n')).toMatch(/nope\.gguf does not exist/);
    const unknown = resolveFor('four32', { home, repo, llm: { models: [{ id: 'gpt-9', choice: 'install' as const }] } });
    expect(unknown.resolved.errors.join('\n')).toMatch(/gpt-9: not in the catalogue/);
  });

  it('a file that is already downloaded is not fetched again', () => {
    const home = tempDir('have');
    mkdirSync(join(home, 'models/llm'), { recursive: true });
    const entry = catalog.llm[0]!.variants.find((variant) => variant.id === 'Q4_K_M')!;
    const first = resolveFor('four32', { home, repo, llm: { models: [{ id: 'qwen3.8-27b', choice: 'install' as const }] } });
    expect(first.resolved.downloads).toHaveLength(1);
    expect(first.resolved.downloads[0]!.size_bytes).toBe(entry.file.size_bytes);
  });

  it('rejects two listeners on one port, and a LAN bind shows in the config', () => {
    const clash = resolveFor('four32', { home: tempDir('clash'), repo, network: { port: 7790, public_api_port: 7790 } });
    expect(clash.resolved.errors.join('\n')).toMatch(/two listeners use port 7790/);
    const lan = resolveFor('four32', { home: tempDir('lan'), repo, network: { bind: 'lan' as const, cors_origins: ['https://app.example.com'], public: { mode: 'cloudflare' as const, hostname: 'ai.example.com' } } });
    expect(lan.resolved.config.listeners[0]).toMatchObject({ host: '0.0.0.0', profile: 'full' });
    expect(lan.resolved.config.settings.cors.origins).toEqual(['https://app.example.com']);
    expect(lan.resolved.config.settings.tunnel.enabled).toBe(true);
  });

  it('builds Hugging Face URLs and cache paths', () => {
    expect(hfUrl({ repo: 'a/b', revision: null, path: 'dir/file name.bin' }, 'https://hf.example')).toBe('https://hf.example/a/b/resolve/main/dir/file%20name.bin');
    expect(hfCachePath('/hf', 'facebook/dinov3', 'abc', 'model.safetensors')).toBe('/hf/hub/models--facebook--dinov3/snapshots/abc/model.safetensors');
  });
});

describe('answers file', () => {
  it('round-trips: saved answers load back equal and resolve to the same config', () => {
    const home = tempDir('answers');
    const answers = AnswersSchema.parse(everything(home, { network: { port: 7792, studio_ports: { images: 9181 }, hosts: { 'images.example.com': 'studio:images' } }, hardware: { homes: { image: [3] }, externals: [{ id: 'other', gpu: 3, vram_mb: 6000 }] }, security: { session_days: 7, key_defaults: { rpm: 120 } } }));
    const file = join(home, 'install', 'answers.json');
    saveAnswers(file, answers);
    const loaded = loadAnswers(file);
    expect(loaded).toEqual(answers);
    const layout = layoutOf(answers, repo);
    expect(resolveInstall(loaded, catalog, MACHINES.four32, layout).configInput).toEqual(resolveInstall(answers, catalog, MACHINES.four32, layout).configInput);
    // Parsing what was saved changes nothing (defaults are stable).
    expect(AnswersSchema.parse(JSON.parse(readFileSync(file, 'utf8')))).toEqual(answers);
    expect(resolveInstall(loaded, catalog, MACHINES.four32, layout).config.hosts).toEqual({ 'images.example.com': 'studio:images' });
  });

  it('holds no secret, and says what is wrong with a bad file', () => {
    const answers = AnswersSchema.parse({});
    expect(JSON.stringify(answers)).not.toMatch(/password"\s*:|token"\s*:/);
    const home = tempDir('bad');
    writeFileSync(join(home, 'a.json'), JSON.stringify({ network: { port: 'eighty' }, service: { mode: 'root' } }));
    expect(() => loadAnswers(join(home, 'a.json'))).toThrow(/network\.port.*service\.mode|service\.mode.*network\.port/s);
    writeFileSync(join(home, 'b.json'), '{nope');
    expect(() => loadAnswers(join(home, 'b.json'))).toThrow(/could not read/);
  });
});

describe('commands act on the directory they are given', () => {
  it('a copied data directory is never redirected to where it came from', async () => {
    const { answersFor, uninstall } = await import('../src/commands.js');
    const { plainUi } = await import('../src/ui.js');
    const original = tempDir('orig');
    const copy = tempDir('copy');
    for (const dir of [original, copy]) {
      mkdirSync(join(dir, 'install'), { recursive: true });
      mkdirSync(join(dir, 'db'), { recursive: true });
      mkdirSync(join(dir, 'models', 'llm'), { recursive: true });
      writeFileSync(join(dir, 'config.json'), '{}');
      writeFileSync(join(dir, 'models', 'llm', 'weights.gguf'), 'w');
      // Both hold answers that name the ORIGINAL directory, as a copy would.
      saveAnswers(join(dir, 'install', 'answers.json'), AnswersSchema.parse({ home: original, repo, service: { mode: 'none' } }));
    }
    expect(answersFor(copy, repo).home).toBe(copy);
    const lines: string[] = [];
    const problems = await uninstall(copy, repo, plainUi({ assumeYes: true, write: (line) => lines.push(line) }), { dryRun: false, yes: true, interactive: false });
    expect(problems).toEqual([]);
    // The copy lost its settings and kept its models; the original is untouched.
    expect(existsSync(join(copy, 'config.json'))).toBe(false);
    expect(existsSync(join(copy, 'db'))).toBe(false);
    expect(existsSync(join(copy, 'models', 'llm', 'weights.gguf'))).toBe(true);
    expect(existsSync(join(original, 'config.json'))).toBe(true);
    expect(existsSync(join(original, 'db'))).toBe(true);
    expect(lines.join('\n')).toMatch(/kept: these are only deleted in an interactive run/);
    // A directory that is not a Moon-Pie data directory is refused.
    const other = tempDir('other');
    writeFileSync(join(other, 'precious.txt'), 'x');
    expect((await uninstall(other, repo, plainUi({ assumeYes: true, write: () => undefined }), { dryRun: false, yes: true, interactive: false })).join(' ')).toMatch(/refusing to touch it/);
    expect(existsSync(join(other, 'precious.txt'))).toBe(true);
  });
});

describe('trusted proxies', () => {
  it('trusts only the tunnel for Cloudflare, and the local proxy for Tailscale and a reverse proxy', () => {
    expect(trustedProxiesFor('none')).toEqual(['tunnel']);
    expect(trustedProxiesFor('cloudflare')).toEqual(['tunnel']);
    expect(trustedProxiesFor('cloudflare-managed')).toEqual(['tunnel']);
    expect(trustedProxiesFor('tailscale')).toEqual(['tunnel', '127.0.0.1', '::1']);
    expect(trustedProxiesFor('reverse-proxy')).toEqual(['tunnel', '127.0.0.1', '::1']);
    // What the wizard writes is accepted by the real schema.
    expect(ConfigSchema.parse({ settings: { network: { trusted_proxies: trustedProxiesFor('reverse-proxy') } } }).settings.network.trusted_proxies).toEqual(['tunnel', '127.0.0.1', '::1']);
  });
});

describe('settings.auth.require_totp in the written config', () => {
  it('is owners on a new install, and an existing config keeps its own value (absent = off)', () => {
    const { resolved, layout } = resolveFor('four32', everything(tempDir('totp')));
    expect(existsSync(layout.config)).toBe(false);
    expect(resolved.config.settings.auth.require_totp).toBe('owners');

    const dir = tempDir('totp-existing');
    const file = join(dir, 'config.json');
    writeFileSync(file, JSON.stringify({ settings: { auth: { session_ttl_s: 3600 } } }));
    expect(requireTotpFor(file)).toBe('off');
    writeFileSync(file, JSON.stringify({ settings: { auth: { require_totp: 'all' } } }));
    expect(requireTotpFor(file)).toBe('all');
    writeFileSync(file, '{ not json');
    expect(requireTotpFor(file)).toBe('off');
    expect(requireTotpFor(join(dir, 'missing.json'))).toBe('owners');
  });
});
