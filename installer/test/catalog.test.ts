import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { detectLlmFiles, fitGenerator, fitLlm, isOptionalDownload, pickVariant } from '../src/catalog.js';
import { catalog, GB, MACHINES } from './helpers.js';

describe('catalogue data', () => {
  it('loads, and every generator entry is backed by a worker manifest', () => {
    expect(catalog.llm.map((entry) => entry.id)).toEqual(['qwen3.8-27b', 'qwen3.8-27b-uncensored', 'qwen4-35b-a3b', 'qwen4-35b-a3b-ninfer', 'qwen4-35b-a3b-1m']);
    expect(catalog.generators.map((model) => model.id).sort()).toEqual(['3d', 'avatar', 'cutout', 'image', 'image-vulkan', 'sound', 'sound-sa3', 'video', 'voice', 'voice-cosyvoice', 'voice-indextts']);
    for (const model of catalog.generators) {
      expect(model.manifest.id, model.id).toBe(model.worker);
      // The smallest usable card is never far above the scheduler's reservation (sound peaks above its gate).
      expect(model.vram_mb).toBeGreaterThanOrEqual(model.min_gpu_vram_mb - 2048);
      expect(model.download_bytes, `${model.id} has a download size`).toBeGreaterThan(0);
      for (const file of [...model.env.requirements, ...(model.env.environment_yml ? [model.env.environment_yml] : [])]) expect(existsSync(join(catalog.workers_dir, model.worker, file)), `${model.worker}/${file}`).toBe(true);
      for (const repo of model.gated_repos) expect((model.manifest.downloads ?? []).some((download) => download.repo === repo), `${model.id}: gated repo ${repo} is in the manifest`).toBe(true);
      for (const needed of model.also_needs) expect(catalog.generators.some((other) => other.id === needed)).toBe(true);
    }
  });

  it('names exactly one default LLM, one recommended file per model, and pinned hashes', () => {
    expect(catalog.llm.filter((entry) => entry.llm.default)).toHaveLength(1);
    for (const entry of catalog.llm) {
      expect(entry.variants.filter((variant) => variant.recommended)).toHaveLength(1);
      for (const file of [...entry.variants.map((variant) => variant.file), ...entry.extras.map((extra) => extra.file)]) {
        expect(file.sha256, `${file.path} has a sha256`).toMatch(/^[0-9a-f]{64}$/);
        expect(file.revision, `${file.path} is pinned to a commit`).toMatch(/^[0-9a-f]{40}$/);
      }
    }
    const uncensored = catalog.llm.find((entry) => entry.id === 'qwen3.8-27b-uncensored')!;
    expect(uncensored.variants.find((variant) => variant.recommended)!.file).toMatchObject({ repo: 'OBLITERATUS/Qwen3.8-27B-OBLITERATED', path: 'Qwen3.8-27B-OBLITERATED-Q4_K_M.gguf' });
    expect(uncensored.extras.find((extra) => extra.id === 'mmproj')!.file.path).toBe('mmproj-model-bf16.gguf');
  });

  it('marks the one-time video sources and the Pixal3D engine as optional', () => {
    const video = catalog.generators.find((model) => model.id === 'video')!;
    const optional = (video.manifest.downloads ?? []).filter((download) => isOptionalDownload(video, download));
    expect(optional.map((download) => download.repo)).toEqual(['linoyts/Wan2.2-VACE-Fun-14B-diffusers', 'lightx2v/Wan2.2-Lightning']);
    const threeD = catalog.generators.find((model) => model.id === '3d')!;
    expect(threeD.optional_bytes).toBeGreaterThan(20e9);
    expect(threeD.gated_repos).toEqual(['facebook/dinov3-vitl16-pretrain-lvd1689m']);
  });
});

describe('fit logic', () => {
  const image = catalog.generators.find((model) => model.id === 'image')!;
  const video = catalog.generators.find((model) => model.id === 'video')!;
  const cutout = catalog.generators.find((model) => model.id === 'cutout')!;
  const standard = catalog.llm[0]!;

  it('generators', () => {
    expect(fitGenerator(image, MACHINES.none).fit).toBe('no-gpu');
    expect(fitGenerator(image, MACHINES.one8).fit).toBe('too-small');
    expect(fitGenerator(cutout, MACHINES.one8)).toMatchObject({ fit: 'fits', gpus: [0] });
    expect(fitGenerator(image, MACHINES.one24)).toMatchObject({ fit: 'fits', gpus: [0] });
    expect(fitGenerator(image, MACHINES.four32).gpus).toEqual([0, 1, 2, 3]);
    // Video: two cards or one large one, and a lot of RAM.
    expect(fitGenerator(video, MACHINES.one24).fit).toBe('too-small');
    expect(fitGenerator(video, { gpus: MACHINES.one24.gpus.map((gpu) => ({ ...gpu, vram_mb: 32 * GB })), ram_mb: 128 * GB }).fit).toBe('tight');
    expect(fitGenerator(video, { gpus: MACHINES.two24.gpus, ram_mb: 32 * GB }).fit).toBe('low-ram');
    expect(fitGenerator(video, MACHINES.four32).fit).toBe('fits');
    // A card between the minimum and the tuned figure fits "tight".
    const threeD = catalog.generators.find((model) => model.id === '3d')!;
    expect(fitGenerator(threeD, MACHINES.one24).fit).toBe('tight');
  });

  it('LLM variants by VRAM', () => {
    expect(pickVariant(standard, 80 * GB)?.id).toBe('Q4_K_M');
    expect(pickVariant(standard, 24 * GB)?.id).toBe('Q4_K_M');
    expect(pickVariant(standard, 16 * GB)?.id).toBe('IQ4_XS');
    expect(pickVariant(standard, 12 * GB)?.id).toBe('Q2_K_XL');
    expect(pickVariant(standard, 8 * GB)?.id).toBe('IQ2_XXS');
    expect(pickVariant(standard, 6 * GB)).toBeNull();
    expect(fitLlm(standard, MACHINES.four32)).toMatchObject({ fit: 'fits', variant: 'Q4_K_M' });
    expect(fitLlm(standard, MACHINES.one8)).toMatchObject({ fit: 'tight', variant: 'IQ2_XXS' });
    expect(fitLlm(standard, MACHINES.none)).toMatchObject({ fit: 'tight', gpus: [] });
    expect(fitLlm(standard, { gpus: [], ram_mb: 4 * GB }).fit).toBe('no-gpu');
  });

  it('finds weights that are already on disk', () => {
    const sizes: Record<string, number> = { '/data/models/llm/Qwen3.8-27B-UD-Q4_K_M.gguf': 123, '/data/models/llm/mmproj-BF16.gguf': 45 };
    const found = detectLlmFiles(standard, { models: '/data/models' }, (path) => sizes[path] ?? null);
    expect(found.variants.Q4_K_M).toEqual({ path: '/data/models/llm/Qwen3.8-27B-UD-Q4_K_M.gguf', size_bytes: 123 });
    expect(found.extras.mmproj?.path).toBe('/data/models/llm/mmproj-BF16.gguf');
    expect(found.extras.mtp).toBeUndefined();
  });
});

describe('manifest path roots (worker-paths.ts)', () => {
  it('without an existing install the roots stay placeholders that relocation rewrites; the others follow them', async () => {
    const { loadCatalog } = await import('../src/catalog.js');
    const fresh = loadCatalog({ existing: {} });
    expect(fresh.legacy_root).toBe('${MOONPIE_RUNTIME}');
    expect(fresh.legacy_hf_home).toBe('${MOONPIE_HF_HOME}');
    expect(fresh.existing_install).toBe(false);
    const video = fresh.generators.find((model) => model.id === 'video')!;
    expect(video.manifest.spawn?.env?.VIDEO_SOURCE_DIR).toBe('${MOONPIE_RUNTIME}/models/video-source/wan22-vace-fun-a14b');
    const text = JSON.stringify(fresh.generators.map((model) => model.manifest));
    expect(text.match(/\$\{MOONPIE_[A-Z_]+\}/g)?.every((name) => name === '${MOONPIE_RUNTIME}' || name === '${MOONPIE_HF_HOME}')).toBe(true);
  });

  it('an existing install (paths.local.json or MOONPIE_EXISTING_RUNTIME) fills them in, so its environments are offered', async () => {
    const { loadCatalog } = await import('../src/catalog.js');
    const { existingInstallRoots } = await import('../src/worker-paths.js');
    expect(existingInstallRoots('/nonexistent', { MOONPIE_EXISTING_RUNTIME: '/srv/ai', MOONPIE_EXISTING_HF_HOME: '/srv/hf' })).toEqual({ MOONPIE_RUNTIME: '/srv/ai', MOONPIE_HF_HOME: '/srv/hf' });
    const existing = loadCatalog({ existing: { MOONPIE_RUNTIME: '/srv/ai/', MOONPIE_HF_HOME: '/srv/hf', MOONPIE_VIDEO_SOURCE: '/mnt/slow/video' } });
    expect(existing.legacy_root).toBe('/srv/ai');
    expect(existing.existing_install).toBe(true);
    const video = existing.generators.find((model) => model.id === 'video')!;
    expect(video.manifest.python_env).toBe('/srv/ai/envs/video');
    expect(video.manifest.spawn?.env).toMatchObject({ HF_HOME: '/srv/hf', VIDEO_SOURCE_DIR: '/mnt/slow/video/wan22-vace-fun-a14b' });
    expect(JSON.stringify(existing.generators.map((model) => model.manifest))).not.toContain('${MOONPIE_');
  });

  it('environment builds give pip the runtime root for file://${MOONPIE_RUNTIME}/src/... requirements', async () => {
    const { everything, resolveFor, tempDir } = await import('./helpers.js');
    const { resolved, layout } = resolveFor('four32', everything(tempDir('pipenv')));
    const sound = resolved.envs.find((env) => env.model === 'sound')!;
    expect(sound.commands.some((command) => command.startsWith(`MOONPIE_RUNTIME=${layout.runtime} uv pip install`))).toBe(true);
  });
});
