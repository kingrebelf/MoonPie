/**
 * The GPU scan (`state/hardware.json`) in the pool: models no card can run are switched off and say why, cards a
 * model cannot use are left out of its eligible list, "Enable anyway" overrides, and without a scan nothing changes.
 */
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigSchema, DetectedGpuSchema, HardwareStateSchema, type GpuScanIo } from '@moonpie/shared';
import { parsePoolConfig } from '../../src/pool/config.js';
import { MultiVendorProbe, ninferGpus, readHardwareState, rescanHardware, writeHardwareState } from '../../src/pool/hardware.js';
import { buildRegistry } from '../../src/pool/registry.js';

const v100 = { vendor: 'nvidia', name: 'Tesla V100S-PCIE-32GB', vram_mb: 32768, compute_capability: '7.0', family: 'Volta' } as const;
const rx580 = { vendor: 'amd', name: 'Radeon RX 580', vram_mb: 8192, gfx: 'gfx803', family: 'Polaris', vulkan_index: 0 } as const;
const state = (cards: object[], extra: object = {}) => HardwareStateSchema.parse({ scanned_at: '2026-12-09T00:00:00Z', gpus: cards.map((card, index) => DetectedGpuSchema.parse({ index, ...card })), ...extra });

const config = ConfigSchema.parse({
  models: { llm: [{ id: 'chat', type: 'llama-server', gguf: '/m/chat.gguf', home: [0], vram_mb: 6000 }] },
});
const pool = (extra: object = {}) => parsePoolConfig({ models: { image: { manifest: 'image-sdcpp/manifest.json' }, cutout: {} }, ...extra });

describe('the GPU scan in the pool registry', () => {
  it('no scan: every model on every card, as before', () => {
    const registry = buildRegistry(config, pool(), { gpus: [0, 1], activated: new Set(), hardware: null });
    expect(Object.keys(registry.models).sort()).toEqual(['chat', 'cutout', 'image']);
    expect(registry.autoDisabled).toEqual({});
  });

  it('two RX 580s: the CUDA worker is switched off with a reason, sd.cpp images and Vulkan chat stay', () => {
    const scan = state([rx580, { ...rx580, vulkan_index: 1 }], { llm_backend: 'vulkan' });
    const registry = buildRegistry(config, pool(), { gpus: [0, 1], activated: new Set(), hardware: scan });
    expect(registry.autoDisabled.cutout).toMatch(/CUDA|NVIDIA/);
    expect(registry.models.cutout).toBeUndefined();
    expect(registry.models.image?.eligible).toEqual([0, 1]);
    expect(registry.models.chat?.home).toEqual([0]);
    expect(registry.problems.find((problem) => problem.model === 'cutout')?.reason).toMatch(/switched off/);
  });

  it('a mixed rig keeps CUDA workers on the NVIDIA card only, and a CUDA llama.cpp off the AMD card', () => {
    const scan = state([v100, rx580], { llm_backend: 'cuda' });
    const registry = buildRegistry(config, pool(), { gpus: [0, 1], activated: new Set(), hardware: scan });
    expect(registry.models.cutout?.eligible).toEqual([0]);
    expect(registry.models.chat?.eligible).toEqual([0]);
  });

  it('a chat model whose home card the llama.cpp build cannot use is switched off; Enable anyway brings it back', () => {
    const scan = state([rx580], { llm_backend: 'cuda' });
    const off = buildRegistry(config, pool(), { gpus: [0], activated: new Set(), hardware: scan });
    expect(off.autoDisabled.chat).toMatch(/llama\.cpp \(cuda\)/);
    const forced = buildRegistry(config, pool({ hardware: { force_enabled: ['chat', 'cutout'] } }), { gpus: [0], activated: new Set(), hardware: scan });
    expect(forced.models.chat?.home).toEqual([0]);
    expect(forced.models.cutout?.eligible).toEqual([0]);
    expect(forced.autoDisabled).toEqual({});
  });

  it('auto_disable off ignores the scan', () => {
    const scan = state([rx580], { llm_backend: 'vulkan' });
    const registry = buildRegistry(config, pool({ hardware: { auto_disable: false } }), { gpus: [0], activated: new Set(), hardware: scan });
    expect(registry.models.cutout).toBeDefined();
  });

  it('NInfer cards: only those the installed flavour builds for', () => {
    expect(ninferGpus(state([v100, rx580], { ninfer_flavor: 'volta' }))).toEqual([0]);
    expect(ninferGpus(state([{ ...v100, compute_capability: '8.6', name: 'NVIDIA GeForce RTX 3090', vram_mb: 24576 }], { ninfer_flavor: 'volta' }))).toEqual([]);
  });
});

describe('hardware.json and the probes', () => {
  const fakeIo = (files: Record<string, string>): GpuScanIo => ({
    run: async () => ({ ok: false, stdout: '' }),
    readFile: (path) => files[path] ?? null,
    listDir: (path) => (path === '/sys/class/drm' ? ['card0', 'card0-DP-1', 'renderD128'] : []),
  });

  it('writes and reads the state file', () => {
    const home = mkdtempSync(join(tmpdir(), 'moonpie-hw-'));
    expect(readHardwareState(home)).toBeNull();
    writeHardwareState(home, state([rx580]));
    expect(readHardwareState(home)?.gpus[0]?.name).toBe('Radeon RX 580');
    mkdirSync(join(home, 'state'), { recursive: true });
    writeFileSync(join(home, 'state', 'hardware.json'), 'not json');
    expect(readHardwareState(home)).toBeNull();
  });

  it('reads AMD VRAM from sysfs', async () => {
    const scan = state([{ ...rx580, sysfs: '/sys/class/drm/card0/device' }]);
    const probe = new MultiVendorProbe(() => scan, () => 'nvidia-smi-missing', fakeIo({
      '/sys/class/drm/card0/device/mem_info_vram_total': '8589934592\n',
      '/sys/class/drm/card0/device/mem_info_vram_used': '1073741824\n',
    }));
    expect(await probe.read()).toEqual([{ index: 0, name: 'Radeon RX 580', totalMb: 8192, usedMb: 1024, processes: null }]);
  });

  it('a re-scan keeps the installed llama.cpp build and NInfer flavour', async () => {
    const previous = state([v100], { llm_backend: 'cuda', ninfer_flavor: 'volta' });
    const { state: next } = await rescanHardware(previous, { nvidiaSmi: '', io: fakeIo({}), now: new Date('2026-12-10T00:00:00Z') });
    expect(next).toMatchObject({ scanned_at: '2026-12-10T00:00:00.000Z', llm_backend: 'cuda', ninfer_flavor: 'volta' });
  });
});
