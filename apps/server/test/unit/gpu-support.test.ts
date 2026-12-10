import { describe, expect, it } from 'vitest';
import {
  DetectedGpuSchema, amdFromName, amdFromPciDevice, chooseLlamaBuild, deviceEnv, llmCanUse, ninferFor, ninferForMachine,
  parseLspci, parseNvidiaQuery, parseRocminfo, parseVulkanSummary, rocmSupport, scanGpus, workerCanUse, workerVerdict,
  DEFAULT_GPU_SUPPORT, GpuSupportSchema, type DetectedGpu, type GpuScanIo,
} from '@moonpie/shared';

const gpu = (fields: Partial<DetectedGpu> & Pick<DetectedGpu, 'index' | 'vendor' | 'name' | 'vram_mb'>): DetectedGpu => DetectedGpuSchema.parse(fields);
const v100 = (index: number): DetectedGpu => gpu({ index, vendor: 'nvidia', name: 'Tesla V100S-PCIE-32GB', vram_mb: 32768, compute_capability: '7.0', family: 'Volta' });
const rx580 = (index: number, extra: Partial<DetectedGpu> = {}): DetectedGpu => gpu({ index, vendor: 'amd', name: 'AMD Ellesmere [Radeon RX 470/480/570/570X/580/580X/590]', vram_mb: 8192, gfx: 'gfx803', family: 'Polaris', hip_index: index, vulkan_index: index, ...extra });

describe('card families', () => {
  it('knows an RX 580 by PCI id and by name', () => {
    expect(amdFromPciDevice('67df')).toEqual({ gfx: 'gfx803', family: 'Polaris' });
    expect(amdFromName('Radeon RX 580 Series')?.gfx).toBe('gfx803');
    expect(amdFromPciDevice('744c')?.gfx).toBe('gfx1100');
    expect(amdFromName('Radeon RX 7900 XTX')?.gfx).toBe('gfx1100');
  });
  it('says which AMD cards ROCm runs', () => {
    expect(rocmSupport('gfx803').ok).toBe(false);
    expect(rocmSupport('gfx1100')).toMatchObject({ ok: true, override: null });
    expect(rocmSupport('gfx1031')).toMatchObject({ ok: true, override: '10.3.0' });
  });
});

describe('chooseLlamaBuild', () => {
  it('RX 580: Vulkan, because ROCm dropped Polaris', () => {
    const choice = chooseLlamaBuild([rx580(0)], { rocm: true });
    expect(choice.backend).toBe('vulkan');
    expect(choice.reason).toMatch(/ROCm dropped gfx803/);
  });
  it('RX 7900 XTX with ROCm: ROCm; without: Vulkan', () => {
    const card = gpu({ index: 0, vendor: 'amd', name: 'RX 7900 XTX', vram_mb: 24576, gfx: 'gfx1100' });
    expect(chooseLlamaBuild([card], { rocm: true })).toMatchObject({ backend: 'rocm', gfx_targets: ['gfx1100'] });
    expect(chooseLlamaBuild([card], { rocm: false }).backend).toBe('vulkan');
  });
  it('RX 6700 XT with ROCm carries the override', () => {
    const card = gpu({ index: 0, vendor: 'amd', name: 'RX 6700 XT', vram_mb: 12288, gfx: 'gfx1031' });
    expect(chooseLlamaBuild([card], { rocm: true })).toMatchObject({ backend: 'rocm', hsa_override: '10.3.0' });
  });
  it('NVIDIA: CUDA; mixed makers: Vulkan; nothing: CPU', () => {
    expect(chooseLlamaBuild([v100(0)]).backend).toBe('cuda');
    expect(chooseLlamaBuild([v100(0)], { cuda_toolkit: false }).backend).toBe('vulkan');
    expect(chooseLlamaBuild([v100(0), rx580(1)]).backend).toBe('vulkan');
    expect(chooseLlamaBuild([]).backend).toBe('cpu');
    expect(chooseLlamaBuild([gpu({ index: 0, vendor: 'intel', name: 'Intel UHD', vram_mb: 0, integrated: true })]).backend).toBe('cpu');
    expect(chooseLlamaBuild([gpu({ index: 0, vendor: 'intel', name: 'Intel Arc A770', vram_mb: 16384, family: 'Arc Alchemist' })]).backend).toBe('vulkan');
  });
  it('a CUDA build reaches only NVIDIA cards, Vulkan reaches all discrete ones', () => {
    expect(llmCanUse('cuda', rx580(1))).toBe(false);
    expect(llmCanUse('vulkan', rx580(1))).toBe(true);
    expect(llmCanUse(null, v100(0))).toBe(true);
  });
});

describe('NInfer', () => {
  it('offers the V100 build on a V100, the 3090 build on a 3090 and the upstream build on a 5090', () => {
    expect(ninferFor(v100(0)).flavor?.id).toBe('volta');
    expect(ninferFor(gpu({ index: 0, vendor: 'nvidia', name: 'NVIDIA GeForce RTX 3090', vram_mb: 24576, compute_capability: '8.6' })).flavor?.id).toBe('ampere');
    expect(ninferFor(gpu({ index: 0, vendor: 'nvidia', name: 'NVIDIA GeForce RTX 5090', vram_mb: 32607, compute_capability: '12.0' })).flavor?.id).toBe('blackwell');
  });
  it('refuses small cards and other makers, with the reason', () => {
    expect(ninferFor(gpu({ index: 0, vendor: 'nvidia', name: 'NVIDIA GeForce RTX 3060', vram_mb: 12288, compute_capability: '8.6' })).reason).toMatch(/needs about 21 GB/);
    expect(ninferFor(gpu({ index: 0, vendor: 'nvidia', name: 'Tesla V100-PCIE-16GB', vram_mb: 16384, compute_capability: '7.0' })).flavor).toBeNull();
    expect(ninferFor(rx580(0)).reason).toMatch(/CUDA only/);
    expect(ninferForMachine([v100(0), v100(1), rx580(2)])).toMatchObject({ flavor: { id: 'volta' }, gpus: [0, 1] });
    expect(ninferForMachine([rx580(0)])).toBeNull();
  });
});

describe('PyTorch workers', () => {
  it('runs on NVIDIA 7.0+, not on Pascal, not on AMD without a ROCm build', () => {
    expect(workerCanUse(DEFAULT_GPU_SUPPORT, v100(0)).ok).toBe(true);
    expect(workerCanUse(DEFAULT_GPU_SUPPORT, gpu({ index: 0, vendor: 'nvidia', name: 'NVIDIA GeForce GTX 1080 Ti', vram_mb: 11264, compute_capability: '6.1' })).ok).toBe(false);
    expect(workerCanUse(DEFAULT_GPU_SUPPORT, rx580(0)).reason).toMatch(/needs CUDA/);
  });
  it('a pre-12.8 PyTorch cannot run on an RTX 5090', () => {
    const support = GpuSupportSchema.parse({ max_compute_capability: '9.0' });
    const verdict = workerCanUse(support, gpu({ index: 0, vendor: 'nvidia', name: 'NVIDIA GeForce RTX 5090', vram_mb: 32607, compute_capability: '12.0' }));
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toMatch(/CUDA 12\.8/);
  });
  it('a ROCm worker runs on a ROCm card but not on Polaris', () => {
    const support = GpuSupportSchema.parse({ backends: ['cuda', 'rocm'] });
    expect(workerCanUse(support, gpu({ index: 0, vendor: 'amd', name: 'RX 7900 XTX', vram_mb: 24576, gfx: 'gfx1100' })).ok).toBe(true);
    expect(workerCanUse(support, rx580(0)).ok).toBe(false);
  });
  it('machine verdicts', () => {
    expect(workerVerdict(null, [rx580(0)])).toMatchObject({ ok: false });
    expect(workerVerdict(null, [])).toMatchObject({ ok: false, reason: 'needs a GPU; none was found' });
    expect(workerVerdict(null, [rx580(0), v100(1)])).toMatchObject({ ok: true, gpus: [1] });
  });
});

describe('deviceEnv', () => {
  it('without scan data: CUDA indices as before', () => {
    expect(deviceEnv([2], [])).toEqual({ CUDA_VISIBLE_DEVICES: '2' });
  });
  it('an AMD card hides NVIDIA ones and picks its Vulkan and HIP device', () => {
    const cards = [v100(0), rx580(1, { hip_index: 0, vulkan_index: 1 })];
    cards[0]!.vulkan_index = 0;
    expect(deviceEnv([1], cards)).toEqual({ CUDA_VISIBLE_DEVICES: '', HIP_VISIBLE_DEVICES: '0', GGML_VK_VISIBLE_DEVICES: '1' });
    expect(deviceEnv([0], cards)).toEqual({ CUDA_VISIBLE_DEVICES: '0', GGML_VK_VISIBLE_DEVICES: '0' });
  });
});

const LSPCI = `0000:01:00.0 "VGA compatible controller [0300]" "Advanced Micro Devices, Inc. [AMD/ATI] [1002]" "Ellesmere [Radeon RX 470/480/570/570X/580/580X/590] [67df]" -re7 "Sapphire Technology Limited [174b]" "Nitro+ Radeon RX 580 4GB [e347]"
0000:02:00.0 "VGA compatible controller [0300]" "Advanced Micro Devices, Inc. [AMD/ATI] [1002]" "Ellesmere [Radeon RX 470/480/570/570X/580/580X/590] [67df]" -re7 "Sapphire Technology Limited [174b]" "Nitro+ Radeon RX 580 8GB [e366]"
0000:00:02.0 "VGA compatible controller [0300]" "Intel Corporation [8086]" "CoffeeLake-S GT2 [UHD Graphics 630] [3e92]" "Dell [1028]" "Device [0869]"
0000:00:1f.3 "Audio device [0403]" "Intel Corporation [8086]" "Cannon Lake PCH cAVS [a348]" "Dell [1028]" "Device [0869]"`;

const VULKAN = `Devices:
========
GPU0:
	apiVersion         = 1.3.289
	vendorID           = 0x1002
	deviceID           = 0x67df
	deviceType         = PHYSICAL_DEVICE_TYPE_DISCRETE_GPU
	deviceName         = AMD Radeon RX 580 Series (RADV POLARIS10)
GPU1:
	vendorID           = 0x1002
	deviceID           = 0x67df
	deviceType         = PHYSICAL_DEVICE_TYPE_DISCRETE_GPU
	deviceName         = AMD Radeon RX 580 Series (RADV POLARIS10)
GPU2:
	vendorID           = 0x8086
	deviceID           = 0x3e92
	deviceType         = PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU
	deviceName         = Intel(R) UHD Graphics 630 (CFL GT2)
GPU3:
	vendorID           = 0x10005
	deviceID           = 0x0000
	deviceType         = PHYSICAL_DEVICE_TYPE_CPU
	deviceName         = llvmpipe (LLVM 17.0.6, 256 bits)
`;

function fakeIo(files: Record<string, string>, programs: Record<string, string | null>): GpuScanIo {
  return {
    run: async (cmd) => (programs[cmd] == null ? { ok: false, stdout: '' } : { ok: true, stdout: programs[cmd]! }),
    readFile: (path) => files[path] ?? null,
    listDir: (path) => (path === '/sys/class/drm' ? ['card0', 'card0-DP-1', 'card1', 'card2', 'renderD128', 'version'] : []),
  };
}

describe('scanGpus', () => {
  it('two RX 580s and an Intel iGPU, no NVIDIA driver', async () => {
    const files: Record<string, string> = {
      '/sys/class/drm/card0/device/vendor': '0x8086\n', '/sys/class/drm/card0/device/device': '0x3e92\n', '/sys/class/drm/card0/device/uevent': 'DRIVER=i915\nPCI_SLOT_NAME=0000:00:02.0\n',
      '/sys/class/drm/card1/device/vendor': '0x1002\n', '/sys/class/drm/card1/device/device': '0x67df\n', '/sys/class/drm/card1/device/uevent': 'DRIVER=amdgpu\nPCI_SLOT_NAME=0000:01:00.0\n', '/sys/class/drm/card1/device/mem_info_vram_total': '4294967296\n',
      '/sys/class/drm/card2/device/vendor': '0x1002\n', '/sys/class/drm/card2/device/device': '0x67df\n', '/sys/class/drm/card2/device/uevent': 'DRIVER=amdgpu\nPCI_SLOT_NAME=0000:02:00.0\n', '/sys/class/drm/card2/device/mem_info_vram_total': '8589934592\n',
    };
    const scan = await scanGpus(fakeIo(files, { lspci: LSPCI, vulkaninfo: VULKAN, 'nvidia-smi': null, rocminfo: null }));
    expect(scan.tools).toMatchObject({ nvidia_smi: false, rocm: false, vulkan: true });
    const [igpu, a, b] = [scan.gpus.find((g) => g.vendor === 'intel')!, ...scan.gpus.filter((g) => g.vendor === 'amd')];
    expect(igpu.integrated).toBe(true);
    expect(a).toMatchObject({ vendor: 'amd', vram_mb: 4096, gfx: 'gfx803', family: 'Polaris', vulkan_index: 0, hip_index: 0, integrated: false, sysfs: '/sys/class/drm/card1/device' });
    expect(a!.name).toMatch(/RX 470\/480\/570\/570X\/580/);
    expect(b).toMatchObject({ vram_mb: 8192, vulkan_index: 1, hip_index: 1 });
    expect(igpu.vulkan_index).toBe(2);
    expect(chooseLlamaBuild(scan.gpus).backend).toBe('vulkan');
  });

  it('NVIDIA cards keep nvidia-smi numbers', async () => {
    const smi = '0, Tesla V100S-PCIE-32GB, 32768, 00000000:3B:00.0, 7.0\n1, Tesla V100S-PCIE-32GB, 32768, 00000000:5E:00.0, 7.0\n';
    const scan = await scanGpus(fakeIo({}, { 'nvidia-smi': smi, lspci: '', vulkaninfo: null, rocminfo: null }));
    expect(scan.gpus.map((g) => [g.index, g.compute_capability, g.pci_slot])).toEqual([[0, '7.0', '0000:3b:00.0'], [1, '7.0', '0000:5e:00.0']]);
  });

  it('parsers ignore what they do not know', () => {
    expect(parseNvidiaQuery('garbage\n')).toEqual([]);
    expect(parseNvidiaQuery('0, NVIDIA GeForce RTX 3090, 24576, 00000000:01:00.0, [N/A]')[0]?.compute_capability).toBe('8.6');
    expect(parseLspci(LSPCI).size).toBe(3);
    expect(parseVulkanSummary(VULKAN).map((d) => d.vendor)).toEqual(['1002', '1002', '8086', '10005']);
    expect(parseRocminfo('*******\nAgent 1\n*******\n  Name: AMD Ryzen\n  Device Type: CPU\n*******\nAgent 2\n*******\n  Name: gfx1100\n  Device Type: GPU\n')).toEqual(['gfx1100']);
  });
});
