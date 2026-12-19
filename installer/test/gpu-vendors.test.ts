import { describe, expect, it } from 'vitest';
import { AnswersSchema, layoutOf } from '../src/answers.js';
import { fitGenerator, fitLlm } from '../src/catalog.js';
import { resolveInstall } from '../src/config.js';
import { syntheticMachineOf } from '../src/hardware.js';
import { suggestGenerators } from '../src/models.js';
import { catalog, GB, repo, tempDir } from './helpers.js';

const rx580 = { vendor: 'amd' as const, name: 'Radeon RX 580', vram_mb: 8 * GB, gfx: 'gfx803', family: 'Polaris' };
const v100 = { vendor: 'nvidia' as const, name: 'Tesla V100S-PCIE-32GB', vram_mb: 32 * GB, compute_capability: '7.0', family: 'Volta' };
const rtx3060 = { vendor: 'nvidia' as const, name: 'NVIDIA GeForce RTX 3060', vram_mb: 12 * GB, compute_capability: '8.6', family: 'Ampere' };
const on = (suggestions: ReturnType<typeof suggestGenerators>) => Object.entries(suggestions).filter(([, value]) => value.choice === 'install').map(([id]) => id).sort();
const entry = (id: string) => catalog.llm.find((model) => model.id === id)!;
const generator = (id: string) => catalog.generators.find((model) => model.id === id)!;

describe('GPU vendors in the installer', () => {
  it('2 x RX 580: Vulkan llama.cpp, the sd.cpp image model, no PyTorch workers, no NInfer', () => {
    const machine = syntheticMachineOf([rx580, rx580], 32 * GB, { vulkan: true });
    expect(machine.llama_build.backend).toBe('vulkan');
    expect(machine.llama_build.reason).toMatch(/Vulkan/);
    expect(machine.ninfer).toBeNull();
    expect(fitGenerator(generator('image'), machine).fit).toBe('no-support');
    expect(fitGenerator(generator('image-vulkan'), machine).fit).not.toBe('no-support');
    expect(fitLlm(entry('qwen4-35b-a3b-ninfer'), machine).fit).toBe('no-support');
    expect(fitLlm(entry('qwen4-35b-a3b'), machine).gpus).toEqual([0, 1]);
    const suggestions = suggestGenerators(catalog, machine, { llmOnGpu: true });
    expect(on(suggestions)).toEqual(['image-vulkan']);
    expect(suggestions['3d']!.reason).toMatch(/AMD|ROCm|CUDA|not/i);
  });

  it('with both image engines chosen, an RX 580 gets the sd.cpp one under the `image` pool id', () => {
    const machine = syntheticMachineOf([rx580], 32 * GB, { vulkan: true });
    // A llama-server that does not exist: otherwise the test machine's own build (e.g. CUDA in ~/llama.cpp) decides the backend.
    const answers = AnswersSchema.parse({ home: tempDir('rx580'), repo, llm: { binary: '/nonexistent/moonpie-test/llama-server' }, generators: { image: { choice: 'install' }, 'image-vulkan': { choice: 'install' } } });
    const resolved = resolveInstall(answers, catalog, machine, layoutOf(answers, repo));
    expect(resolved.hardware_state?.llm_backend).toBe('vulkan');
    expect(resolved.warnings.some((line) => line.startsWith('image is left out'))).toBe(true);
    const pool = resolved.config.pool as unknown as { models: Record<string, { enabled: boolean; manifest?: string }> };
    expect(pool.models.image).toMatchObject({ enabled: true, manifest: 'image-sdcpp/manifest.json' });
  });

  it('a chosen model the cards cannot run is written disabled and listed in state/hardware.json', () => {
    const machine = syntheticMachineOf([rx580], 32 * GB, { vulkan: true });
    const answers = AnswersSchema.parse({ home: tempDir('rx580-3d'), repo, generators: { '3d': { choice: 'install' } } });
    const resolved = resolveInstall(answers, catalog, machine, layoutOf(answers, repo));
    expect(Object.keys(resolved.hardware_state?.auto_disabled ?? {})).toContain('3d');
    const pool = resolved.config.pool as unknown as { models: Record<string, { enabled: boolean }> };
    expect(pool.models['3d']!.enabled).toBe(false);
  });

  it('mixed NVIDIA + AMD rig: one Vulkan build for chat, PyTorch workers only on the NVIDIA card', () => {
    const machine = syntheticMachineOf([rtx3060, rx580], 64 * GB, { vulkan: true, nvidia_smi: true });
    expect(machine.llama_build.backend).toBe('vulkan');
    expect(fitGenerator(generator('cutout'), machine).gpus).toEqual([0]);
  });

  it('a V100 machine is offered the NInfer model, which then becomes the default on a whole card', () => {
    const machine = syntheticMachineOf([v100, v100], 128 * GB, { nvidia_smi: true });
    expect(machine.ninfer?.flavor.id).toBe('volta');
    expect(fitLlm(entry('qwen4-35b-a3b-ninfer'), machine)).toMatchObject({ fit: 'fits', gpus: [0, 1] });
    const answers = AnswersSchema.parse({ home: tempDir('v100'), repo, hardware: { ninfer: 'volta' }, llm: { models: [{ id: 'qwen4-35b-a3b-ninfer', choice: 'install', default: true }, { id: 'qwen4-35b-a3b', choice: 'install' }] } });
    const resolved = resolveInstall(answers, catalog, machine, layoutOf(answers, repo));
    const config = resolved.config;
    expect(config.models.default_llm).toBe('qwen4-35b-a3b-ninfer');
    expect(config.models.llm.find((model) => model.id === 'qwen4-35b-a3b-ninfer')).toMatchObject({ engine: 'ninfer', max_replicas: 1 });
    expect(resolved.config.settings.llm.ninfer_binary).toMatch(/runtime\/bin\/ninfer-serve$/);
  });

  it('the 1M-context Qwen 4 is an on-demand extra: same artifact downloaded once, one chat of 1M, long silence allowed', () => {
    const machine = syntheticMachineOf([v100, v100], 128 * GB, { nvidia_smi: true });
    const answers = AnswersSchema.parse({ home: tempDir('v100-1m'), repo, hardware: { ninfer: 'volta' }, llm: { models: [{ id: 'qwen4-35b-a3b-ninfer', choice: 'install', default: true }, { id: 'qwen4-35b-a3b-1m', choice: 'install' }] } });
    const resolved = resolveInstall(answers, catalog, machine, layoutOf(answers, repo));
    expect(resolved.config.models.default_llm).toBe('qwen4-35b-a3b-ninfer');
    expect(resolved.config.models.llm.find((model) => model.id === 'qwen4-35b-a3b-1m')).toMatchObject({
      engine: 'ninfer', parallel: 1, ctx_per_slot: 1048576, min_replicas: 0, max_replicas: 1, host_ram_mb: 24576, upstream_idle_timeout_s: 3600,
      ninfer: { kv_dtype: 'k8v4' },
    });
    expect(resolved.downloads.filter((item) => item.dest.endsWith('qwen4_35b_a3b.ninfer'))).toHaveLength(1);
  });

  it('an RTX 3060 (12 GB) gets no NInfer: too little VRAM', () => {
    const machine = syntheticMachineOf([rtx3060], 32 * GB, { nvidia_smi: true });
    expect(machine.ninfer).toBeNull();
    expect(machine.llama_build.backend).toBe('cuda');
  });
});
