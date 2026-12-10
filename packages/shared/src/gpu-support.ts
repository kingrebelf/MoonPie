import { z } from 'zod';

/**
 * Which GPU can run what (docs/GPU-SUPPORT.md). Moon-Pie was built on NVIDIA cards, but people run it on whatever they
 * have: an AMD RX 580, an Intel Arc, a GeForce, a V100. This module is pure: the installer and the server feed it what
 * the machine reports (nvidia-smi, the kernel's DRM devices in /sys, lspci, vulkaninfo, rocminfo) and it answers:
 *
 *  - which llama.cpp build fits the machine (CUDA, ROCm, Vulkan or CPU), so chat models run on any card;
 *  - which NInfer build fits a card, if any (V100, RTX 3090 / 4090 class, RTX 5090 class);
 *  - which PyTorch workers (image, video, 3D, sound, voice...) a card can run, and why not when it cannot.
 *
 * Reading the machine goes through an injected `GpuScanIo`, so this file has no Node imports and tests feed it text.
 */

export const GPU_VENDORS = ['nvidia', 'amd', 'intel', 'other'] as const;
export type GpuVendor = (typeof GPU_VENDORS)[number];

/** How llama.cpp reaches a GPU. `cpu`: no GPU at all, or none llama.cpp can use. */
export const LLM_BACKENDS = ['cuda', 'rocm', 'vulkan', 'cpu'] as const;
export type LlmBackend = (typeof LLM_BACKENDS)[number];

/** How a PyTorch worker reaches a GPU. */
export const TORCH_BACKENDS = ['cuda', 'rocm'] as const;
export type TorchBackend = (typeof TORCH_BACKENDS)[number];

export const PCI_VENDOR: Record<string, GpuVendor> = { '10de': 'nvidia', '1002': 'amd', '1022': 'amd', '8086': 'intel' };

export const DetectedGpuSchema = z.object({
  /** Moon-Pie's GPU number. NVIDIA cards keep nvidia-smi's index; other cards follow, in PCI order. */
  index: z.number().int().min(0),
  vendor: z.enum(GPU_VENDORS),
  name: z.string(),
  /** 0 when the size could not be read (some Intel cards): the wizard asks, and the pool uses `pool.gpus`. */
  vram_mb: z.number().int().min(0),
  /** `0000:03:00.0`, when known. */
  pci_slot: z.string().nullable().default(null),
  /** PCI device id, four hex digits (`67df` for an RX 580). */
  pci_device: z.string().nullable().default(null),
  /** Built into the CPU (shares system RAM): listed, never used for models. */
  integrated: z.boolean().default(false),
  /** NVIDIA compute capability, `7.0` for a V100, `8.6` for an RTX 3090. */
  compute_capability: z.string().nullable().default(null),
  /** AMD shader ISA, `gfx803` for an RX 580, `gfx1100` for an RX 7900 XTX. */
  gfx: z.string().nullable().default(null),
  /** Architecture name: Volta, Ampere, Ada, Blackwell, Polaris, RDNA 3, Alchemist... */
  family: z.string().default(''),
  /** Device number in llama.cpp's Vulkan list (`GGML_VK_VISIBLE_DEVICES`), when vulkaninfo saw the card. */
  vulkan_index: z.number().int().min(0).nullable().default(null),
  /** Device number for ROCm (`HIP_VISIBLE_DEVICES`), AMD cards only. */
  hip_index: z.number().int().min(0).nullable().default(null),
  /** The card's DRM device folder in /sys (AMD: VRAM use is read there), when known. */
  sysfs: z.string().nullable().default(null),
});
export type DetectedGpu = z.infer<typeof DetectedGpuSchema>;
export type DetectedGpuInput = z.input<typeof DetectedGpuSchema>;

/** What the machine has for GPUs, written by the installer and by Settings → Hardware → Re-scan (`state/hardware.json`). */
export const HardwareStateSchema = z.object({
  scanned_at: z.string().nullable().default(null),
  gpus: z.array(DetectedGpuSchema).default([]),
  tools: z
    .object({
      nvidia_smi: z.boolean().default(false),
      nvidia_driver: z.string().nullable().default(null),
      rocm: z.boolean().default(false),
      vulkan: z.boolean().default(false),
    })
    .prefault({}),
  /** The llama.cpp build the installer chose (or found): which cards chat models can use. Null: unknown, any card. */
  llm_backend: z.enum(LLM_BACKENDS).nullable().default(null),
  /** `HSA_OVERRIDE_GFX_VERSION` for ROCm on a card ROCm runs only with the override (an RX 6700 XT: `10.3.0`). */
  hsa_override: z.string().nullable().default(null),
  /** The NInfer build that was installed, if any. */
  ninfer_flavor: z.string().nullable().default(null),
  /** Features Moon-Pie switched off because no card here can run them: model id -> the reason. */
  auto_disabled: z.record(z.string(), z.string()).default({}),
  errors: z.array(z.string()).default([]),
});
export type HardwareState = z.infer<typeof HardwareStateSchema>;

/**
 * What a worker needs from its GPU: `gpu_support` in its manifest.json. A worker without one needs CUDA 7.0 or newer
 * (the workers were built and tuned on V100).
 */
export const GpuSupportSchema = z.object({
  /** GPU stacks the worker's Python environment is built for. */
  backends: z.array(z.enum(TORCH_BACKENDS)).default(['cuda']),
  /** Oldest NVIDIA compute capability the worker runs on. */
  min_compute_capability: z.string().default('7.0'),
  /**
   * Newest NVIDIA compute capability its PyTorch build has kernels for. PyTorch wheels before CUDA 12.8 stop at 9.0
   * (Hopper), so an RTX 50-series card (12.0) cannot run them. Null: no limit.
   */
  max_compute_capability: z.string().nullable().default(null),
  /**
   * Runs through Vulkan (stable-diffusion.cpp, llama.cpp): any discrete card of any maker. Then `backends` and the
   * compute capability limits are not consulted.
   */
  vulkan: z.boolean().default(false),
  /** AMD ISAs it runs on with ROCm; empty = every ISA ROCm supports. */
  rocm_gfx: z.array(z.string()).default([]),
  /** Free text for the installer and Settings → Hardware (why a limit is there). */
  note: z.string().default(''),
});
export type GpuSupport = z.infer<typeof GpuSupportSchema>;
export const DEFAULT_GPU_SUPPORT: GpuSupport = GpuSupportSchema.parse({});

// ---- NVIDIA --------------------------------------------------------------------------------------------------------

/** `7.0` -> 70; garbage -> null. */
export function ccNumber(cc: string | null | undefined): number | null {
  const match = /^(\d+)\.(\d+)$/.exec((cc ?? '').trim());
  return match ? Number(match[1]) * 10 + Number(match[2]) : null;
}

export function nvidiaFamily(cc: string | null): string {
  const n = ccNumber(cc);
  if (n === null) return '';
  if (n < 50) return 'Kepler or older';
  if (n < 60) return 'Maxwell';
  if (n < 70) return 'Pascal';
  if (n < 75) return 'Volta';
  if (n < 80) return 'Turing';
  if (n < 89) return 'Ampere';
  if (n < 90) return 'Ada';
  if (n < 100) return 'Hopper';
  return 'Blackwell';
}

/** Compute capability from the card's name, for a driver too old to report `compute_cap`. */
export function nvidiaCcFromName(name: string): string | null {
  const n = name.toLowerCase();
  const rules: [RegExp, string][] = [
    [/rtx pro \d+ blackwell|rtx 50\d0|rtx 5090/, '12.0'],
    [/\bb(100|200)\b|gb200/, '10.0'],
    [/\bh(100|200|800)\b|gh200/, '9.0'],
    [/rtx 40\d0|\bl4\b|\bl40s?\b|rtx \d+ ada|rtx 2000 ada/, '8.9'],
    [/\ba100\b|\ba800\b|\ba30\b/, '8.0'],
    [/rtx 30\d0|\ba10g?\b|\ba16\b|\ba40\b|rtx a\d+|\ba2\b/, '8.6'],
    [/jetson orin|\bagx orin/, '8.7'],
    [/rtx 20\d0|gtx 16\d0|titan rtx|quadro rtx|\bt4\b|\bt1000\b|\bt400\b|\bt600\b/, '7.5'],
    [/\bv100|titan v\b|quadro gv100/, '7.0'],
    [/gtx 10\d0|titan xp|titan x \(pascal\)|\bp40\b|\bp4\b|\bp6000\b|quadro p\d+/, '6.1'],
    [/\bp100\b/, '6.0'],
    [/gtx 9\d0|gtx 750|\bm40\b|\bm60\b|titan x\b/, '5.2'],
  ];
  return rules.find(([re]) => re.test(n))?.[1] ?? null;
}

// ---- AMD -----------------------------------------------------------------------------------------------------------

interface AmdRange { from: number; to: number; gfx: string; family: string }
const AMD_RANGES: AmdRange[] = [
  // Polaris: RX 460-590, RX 540/550, Radeon Pro WX x100.
  { from: 0x67c0, to: 0x67ff, gfx: 'gfx803', family: 'Polaris' },
  { from: 0x6980, to: 0x699f, gfx: 'gfx803', family: 'Polaris' },
  { from: 0x6fd0, to: 0x6fdf, gfx: 'gfx803', family: 'Polaris' },
  // Fiji (R9 Fury / Nano), Tonga (R9 285/380).
  { from: 0x7300, to: 0x730f, gfx: 'gfx803', family: 'Fiji' },
  { from: 0x6920, to: 0x693f, gfx: 'gfx802', family: 'Tonga' },
  // Vega 10 (RX Vega 56/64, MI25), Vega 20 (Radeon VII, MI50/60).
  { from: 0x6860, to: 0x687f, gfx: 'gfx900', family: 'Vega' },
  { from: 0x66a0, to: 0x66af, gfx: 'gfx906', family: 'Vega 20' },
  // CDNA: MI100, MI200, MI300.
  { from: 0x7388, to: 0x738f, gfx: 'gfx908', family: 'CDNA' },
  { from: 0x7400, to: 0x740f, gfx: 'gfx90a', family: 'CDNA 2' },
  { from: 0x74a0, to: 0x74bf, gfx: 'gfx942', family: 'CDNA 3' },
  // RDNA 1: RX 5500-5700.
  { from: 0x7310, to: 0x731f, gfx: 'gfx1010', family: 'RDNA 1' },
  { from: 0x7340, to: 0x734f, gfx: 'gfx1012', family: 'RDNA 1' },
  // RDNA 2: RX 6400-6950.
  { from: 0x73a0, to: 0x73bf, gfx: 'gfx1030', family: 'RDNA 2' },
  { from: 0x73c0, to: 0x73df, gfx: 'gfx1031', family: 'RDNA 2' },
  { from: 0x73e0, to: 0x73ff, gfx: 'gfx1032', family: 'RDNA 2' },
  { from: 0x7420, to: 0x743f, gfx: 'gfx1034', family: 'RDNA 2' },
  // RDNA 3: RX 7600-7900, W7000.
  { from: 0x7440, to: 0x745f, gfx: 'gfx1100', family: 'RDNA 3' },
  { from: 0x7460, to: 0x747f, gfx: 'gfx1101', family: 'RDNA 3' },
  { from: 0x7480, to: 0x749f, gfx: 'gfx1102', family: 'RDNA 3' },
  // RDNA 4: RX 9060 / 9070.
  { from: 0x7550, to: 0x755f, gfx: 'gfx1201', family: 'RDNA 4' },
  { from: 0x7590, to: 0x759f, gfx: 'gfx1200', family: 'RDNA 4' },
];

export function amdFromPciDevice(device: string | null | undefined): { gfx: string; family: string } | null {
  const id = Number.parseInt((device ?? '').replace(/^0x/i, ''), 16);
  if (!Number.isFinite(id)) return null;
  const hit = AMD_RANGES.find((range) => id >= range.from && id <= range.to);
  return hit ? { gfx: hit.gfx, family: hit.family } : null;
}

export function amdFromName(name: string): { gfx: string; family: string } | null {
  const n = name.toLowerCase();
  const rules: [RegExp, string, string][] = [
    [/rx (4[6-9]0|5[4-9]0)\b|rx 4\d0\/|rx 5\d0\/|polaris|ellesmere|baffin|lexa/, 'gfx803', 'Polaris'],
    [/vega (56|64)|vega 10|\bmi25\b/, 'gfx900', 'Vega'],
    [/radeon vii|vega 20|\bmi50\b|\bmi60\b/, 'gfx906', 'Vega 20'],
    [/rx 5[5-7]00/, 'gfx1010', 'RDNA 1'],
    [/rx 6[89]\d0|rx 6800|rx 6900|rx 6950|w6800|navi 21/, 'gfx1030', 'RDNA 2'],
    [/rx 67\d0|navi 22/, 'gfx1031', 'RDNA 2'],
    [/rx 66\d0|rx 6600|navi 23/, 'gfx1032', 'RDNA 2'],
    [/rx 6[45]\d0|navi 24/, 'gfx1034', 'RDNA 2'],
    [/rx 79\d0|w7900|w7800|navi 31/, 'gfx1100', 'RDNA 3'],
    [/rx 7[78]00|navi 32/, 'gfx1101', 'RDNA 3'],
    [/rx 76\d0|navi 33/, 'gfx1102', 'RDNA 3'],
    [/rx 907\d|r9700|navi 48/, 'gfx1201', 'RDNA 4'],
    [/rx 906\d|navi 44/, 'gfx1200', 'RDNA 4'],
    [/\bmi100\b/, 'gfx908', 'CDNA'],
    [/\bmi2[15]0\b/, 'gfx90a', 'CDNA 2'],
    [/\bmi3\d\dx?\b/, 'gfx942', 'CDNA 3'],
  ];
  const hit = rules.find(([re]) => re.test(n));
  return hit ? { gfx: hit[1], family: hit[2] } : null;
}

/** ROCm's own list (6.4 / 7.x) and what runs with `HSA_OVERRIDE_GFX_VERSION`. Everything else: no ROCm. */
const ROCM_OFFICIAL = new Set(['gfx908', 'gfx90a', 'gfx942', 'gfx950', 'gfx1030', 'gfx1100', 'gfx1101', 'gfx1102', 'gfx1151', 'gfx1200', 'gfx1201']);
const ROCM_OVERRIDE: Record<string, string> = { gfx1031: '10.3.0', gfx1032: '10.3.0', gfx1033: '10.3.0', gfx1034: '10.3.0', gfx1035: '10.3.0', gfx1036: '10.3.0', gfx1103: '11.0.0', gfx1150: '11.0.0' };

export function rocmSupport(gfx: string | null): { ok: boolean; override: string | null; reason: string } {
  if (!gfx) return { ok: false, override: null, reason: 'the card\'s ISA is unknown' };
  if (ROCM_OFFICIAL.has(gfx)) return { ok: true, override: null, reason: `${gfx} is supported by ROCm` };
  const override = ROCM_OVERRIDE[gfx];
  if (override) return { ok: true, override, reason: `${gfx} runs ROCm with HSA_OVERRIDE_GFX_VERSION=${override} (not on AMD's list)` };
  if (gfx === 'gfx803' || gfx === 'gfx802') return { ok: false, override: null, reason: `ROCm dropped ${gfx} (Polaris / Fiji / Tonga) in version 5` };
  if (gfx === 'gfx900' || gfx === 'gfx906') return { ok: false, override: null, reason: `current ROCm no longer supports ${gfx} (Vega)` };
  return { ok: false, override: null, reason: `${gfx} is not supported by ROCm` };
}

// ---- Intel ---------------------------------------------------------------------------------------------------------

/** Discrete Intel cards by PCI device id: Arc Alchemist (A-series, 0x56xx) and Battlemage (B-series, 0xe20x-0xe21x). */
export function intelDiscrete(device: string | null | undefined): { family: string; vram_mb: number } | null {
  const id = Number.parseInt((device ?? '').replace(/^0x/i, ''), 16);
  if (!Number.isFinite(id)) return null;
  const known: Record<number, number> = { 0x56a0: 16384, 0x56a1: 8192, 0x56a5: 6144, 0x56a6: 6144, 0x5690: 16384, 0x5691: 8192, 0x5692: 8192, 0xe20b: 12288, 0xe20c: 10240, 0xe211: 24576, 0xe212: 24576 };
  if (id >= 0x5690 && id <= 0x56bf) return { family: 'Arc Alchemist', vram_mb: known[id] ?? 0 };
  if (id >= 0xe200 && id <= 0xe22f) return { family: 'Arc Battlemage', vram_mb: known[id] ?? 0 };
  return null;
}

// ---- What runs where -----------------------------------------------------------------------------------------------

export interface LlamaBuildChoice {
  backend: LlmBackend;
  /** One plain sentence for the installer and Settings → Hardware. */
  reason: string;
  /** Set for ROCm on a card that needs the override. */
  hsa_override: string | null;
  /** AMD ISAs to build for (`-DAMDGPU_TARGETS`), with ROCm. */
  gfx_targets: string[];
}

/** Cards models may use: not integrated, with VRAM. */
export function usableGpus(gpus: readonly DetectedGpu[]): DetectedGpu[] {
  return gpus.filter((gpu) => !gpu.integrated);
}

/**
 * The llama.cpp build for this machine. NVIDIA only: CUDA (fastest), or Vulkan when no CUDA toolkit can build it. AMD
 * only: ROCm when it is installed and every card is on its list, else Vulkan (an RX 580 runs llama.cpp well on
 * Vulkan, about 35 tok/s for a 4B model). Intel: Vulkan. A mix of vendors: Vulkan, the one build that reaches them all.
 */
export function chooseLlamaBuild(gpus: readonly DetectedGpu[], tools: { cuda_toolkit?: boolean; rocm?: boolean } = {}): LlamaBuildChoice {
  const usable = usableGpus(gpus);
  const none = { hsa_override: null, gfx_targets: [] as string[] };
  if (usable.length === 0) return { backend: 'cpu', reason: 'no GPU was found: models run on the CPU (slow, a few tokens per second)', ...none };
  const vendors = new Set(usable.map((gpu) => gpu.vendor));
  if (vendors.size > 1) return { backend: 'vulkan', reason: `cards of more than one maker (${[...vendors].join(' + ')}): the Vulkan build is the one that runs on all of them`, ...none };
  const vendor = [...vendors][0];
  if (vendor === 'nvidia') {
    const old = usable.filter((gpu) => (ccNumber(gpu.compute_capability) ?? 70) < 50);
    if (old.length === usable.length) return { backend: 'vulkan', reason: 'these NVIDIA cards are older than current CUDA supports: the Vulkan build runs them', ...none };
    return tools.cuda_toolkit === false
      ? { backend: 'vulkan', reason: 'NVIDIA card without a CUDA toolkit to build with: the Vulkan build runs on it (a little slower than CUDA)', ...none }
      : { backend: 'cuda', reason: 'NVIDIA card: llama.cpp built with CUDA', ...none };
  }
  if (vendor === 'amd') {
    const support = usable.map((gpu) => ({ gpu, ...rocmSupport(gpu.gfx) }));
    const blocked = support.filter((entry) => !entry.ok);
    if (blocked.length) return { backend: 'vulkan', reason: `${blocked[0]!.gpu.name}: ${blocked[0]!.reason}, so llama.cpp runs on it with Vulkan (works on any AMD card from the RX 400 series on)`, ...none };
    if (!tools.rocm) return { backend: 'vulkan', reason: 'AMD card without ROCm installed: llama.cpp runs on it with Vulkan (install ROCm for a little more speed)', ...none };
    const overrides = [...new Set(support.map((entry) => entry.override).filter((value): value is string => value !== null))];
    if (overrides.length > 1) return { backend: 'vulkan', reason: 'AMD cards that need different ROCm overrides cannot share one ROCm build: Vulkan runs them all', ...none };
    return { backend: 'rocm', reason: 'AMD card supported by ROCm: llama.cpp built with HIP', hsa_override: overrides[0] ?? null, gfx_targets: [...new Set(usable.map((gpu) => gpu.gfx!))] };
  }
  return { backend: 'vulkan', reason: `${usable[0]!.name}: llama.cpp runs on it with Vulkan`, ...none };
}

/** Which cards a llama.cpp build can use. */
export function llmCanUse(backend: LlmBackend | null, gpu: DetectedGpu): boolean {
  if (gpu.integrated) return false;
  if (backend === null || backend === 'vulkan') return true;
  if (backend === 'cuda') return gpu.vendor === 'nvidia';
  if (backend === 'rocm') return gpu.vendor === 'amd' && rocmSupport(gpu.gfx).ok;
  return false;
}

// ---- NInfer --------------------------------------------------------------------------------------------------------

export interface NinferFlavor {
  id: 'volta' | 'ampere' | 'blackwell';
  title: string;
  repo: string;
  /** Pinned commit: change it only after a test on that card. */
  commit: string;
  /** Compute capabilities it has kernels for. */
  compute_capabilities: string[];
  min_vram_mb: number;
  /** Which CUDA toolkits build it. */
  cuda: string;
  models: string;
  /** Measured on a real card by Moon-Pie (true) or only by the fork's author (false). */
  tested_here: boolean;
}

export const NINFER_FLAVORS: Record<NinferFlavor['id'], NinferFlavor> = {
  volta: {
    id: 'volta',
    title: 'NInfer for V100 (ninfer-volta)',
    repo: 'https://github.com/drcain1/ninfer-volta.git',
    commit: 'ccad49ba1236aeff0fc82e5d806bde1aa9250775',
    compute_capabilities: ['7.0'],
    min_vram_mb: 30_000,
    cuda: '12.8 or 12.9 (CUDA 13 dropped V100)',
    models: 'Qwen4-35B-A3B, Qwen3.5 / 3.6 / 3.8 27B, Inkling-2-Mini',
    tested_here: true,
  },
  ampere: {
    id: 'ampere',
    title: 'NInfer for RTX 3090 / 4090 (ninfer-3090)',
    repo: 'https://github.com/Don-Chad/ninfer-3090.git',
    commit: '115dee6b4d2df1c2d491da498515bdeb4f7e3f01',
    compute_capabilities: ['8.0', '8.6', '8.9'],
    min_vram_mb: 22_000,
    cuda: '12.8 or newer',
    models: 'Qwen3.8-27B, Qwen3.6-35B-A3B, Qwen3.6-27B',
    tested_here: false,
  },
  blackwell: {
    id: 'blackwell',
    title: 'NInfer for RTX 5090 (upstream NInfer)',
    repo: 'https://github.com/Neroued/ninfer.git',
    commit: 'dc60e8e94c3562386389b3ded024223e7000ffd1',
    compute_capabilities: ['12.0'],
    min_vram_mb: 30_000,
    cuda: '13.x (13.4 validated upstream)',
    models: 'Qwen4-35B-A3B, Qwen3.8-27B, Inkling-2-Mini',
    tested_here: false,
  },
};

/** The NInfer build for a card, or why there is none. */
export function ninferFor(gpu: DetectedGpu): { flavor: NinferFlavor | null; reason: string } {
  if (gpu.vendor !== 'nvidia') return { flavor: null, reason: 'NInfer is CUDA only (NVIDIA cards)' };
  const cc = gpu.compute_capability ?? nvidiaCcFromName(gpu.name);
  const flavor = Object.values(NINFER_FLAVORS).find((entry) => cc !== null && entry.compute_capabilities.includes(cc));
  if (!flavor) return { flavor: null, reason: `no NInfer build has kernels for compute capability ${cc ?? 'unknown'} (${nvidiaFamily(cc) || gpu.name}); it exists for V100, RTX 3090/4090 and RTX 5090` };
  if (gpu.vram_mb < flavor.min_vram_mb) return { flavor: null, reason: `${flavor.title} needs about ${Math.round(flavor.min_vram_mb / 1024)} GB of VRAM; this card has ${Math.round(gpu.vram_mb / 1024)} GB` };
  return { flavor, reason: `${flavor.title} runs ${flavor.models}${flavor.tested_here ? '' : ' (not yet tested by Moon-Pie on this card)'}` };
}

/** The NInfer build to offer for a machine: the one most cards fit (largest VRAM wins a tie). */
export function ninferForMachine(gpus: readonly DetectedGpu[]): { flavor: NinferFlavor; gpus: number[] } | null {
  const by = new Map<string, number[]>();
  for (const gpu of usableGpus(gpus)) {
    const { flavor } = ninferFor(gpu);
    if (flavor) by.set(flavor.id, [...(by.get(flavor.id) ?? []), gpu.index]);
  }
  const best = [...by.entries()].sort((a, b) => b[1].length - a[1].length)[0];
  return best ? { flavor: NINFER_FLAVORS[best[0] as NinferFlavor['id']], gpus: best[1] } : null;
}

// ---- PyTorch workers -----------------------------------------------------------------------------------------------

/** Can this card run a worker with these needs? */
export function workerCanUse(support: GpuSupport, gpu: DetectedGpu): { ok: boolean; reason: string } {
  if (gpu.integrated) return { ok: false, reason: `${gpu.name} is built into the CPU` };
  if (support.vulkan) return { ok: true, reason: 'Vulkan' };
  if (gpu.vendor === 'nvidia') {
    if (!support.backends.includes('cuda')) return { ok: false, reason: 'it has no CUDA build' };
    const cc = gpu.compute_capability ?? nvidiaCcFromName(gpu.name);
    const n = ccNumber(cc);
    if (n === null) return { ok: true, reason: 'CUDA (compute capability unknown)' };
    const min = ccNumber(support.min_compute_capability) ?? 0;
    if (n < min) return { ok: false, reason: `${gpu.name} (${nvidiaFamily(cc)}, ${cc}) is older than the ${support.min_compute_capability} its CUDA libraries need` };
    const max = ccNumber(support.max_compute_capability);
    if (max !== null && n > max) return { ok: false, reason: `its PyTorch build has no kernels for ${gpu.name} (${nvidiaFamily(cc)}, ${cc}); it needs a CUDA 12.8 build of PyTorch` };
    return { ok: true, reason: 'CUDA' };
  }
  if (gpu.vendor === 'amd') {
    if (!support.backends.includes('rocm')) return { ok: false, reason: 'it needs CUDA (an NVIDIA card); it has no ROCm build yet' };
    const rocm = rocmSupport(gpu.gfx);
    if (!rocm.ok) return { ok: false, reason: rocm.reason };
    if (support.rocm_gfx.length && !support.rocm_gfx.includes(gpu.gfx ?? '')) return { ok: false, reason: `its ROCm build does not cover ${gpu.gfx}` };
    return { ok: true, reason: 'ROCm' };
  }
  return { ok: false, reason: `it needs CUDA (an NVIDIA card)${support.backends.includes('rocm') ? ' or ROCm (a recent AMD card)' : ''}` };
}

export interface FeatureVerdict {
  ok: boolean;
  /** Cards it can use. */
  gpus: number[];
  reason: string;
}

/** Can any card here run a worker? `gpus` empty in the input means no GPU at all. */
export function workerVerdict(support: GpuSupport | null | undefined, gpus: readonly DetectedGpu[], options: { min_vram_mb?: number } = {}): FeatureVerdict {
  const needs = support ?? DEFAULT_GPU_SUPPORT;
  const usable = usableGpus(gpus);
  if (usable.length === 0) return { ok: false, gpus: [], reason: 'needs a GPU; none was found' };
  const checks = usable.map((gpu) => ({ gpu, ...workerCanUse(needs, gpu) }));
  const able = checks.filter((check) => check.ok && (options.min_vram_mb === undefined || check.gpu.vram_mb === 0 || check.gpu.vram_mb >= options.min_vram_mb));
  if (able.length) return { ok: true, gpus: able.map((check) => check.gpu.index), reason: able.length === usable.length ? 'runs on every card' : `runs on GPU ${able.map((check) => check.gpu.index).join(', ')}` };
  const first = checks.find((check) => !check.ok);
  if (first) return { ok: false, gpus: [], reason: first.reason };
  return { ok: false, gpus: [], reason: `needs a card with ${Math.round((options.min_vram_mb ?? 0) / 1024)} GB of VRAM` };
}

/** One line per card for the installer and Settings → Hardware: what runs there. */
export function gpuPathSummary(gpu: DetectedGpu, llm: LlmBackend | null): string {
  if (gpu.integrated) return 'built into the CPU: not used for models';
  const parts: string[] = [];
  parts.push(llmCanUse(llm, gpu) ? `chat models: llama.cpp (${llm === null ? 'any build' : llm === 'cuda' ? 'CUDA' : llm === 'rocm' ? 'ROCm' : 'Vulkan'})` : 'chat models: not with this llama.cpp build');
  const torch = workerCanUse(DEFAULT_GPU_SUPPORT, gpu);
  parts.push(torch.ok ? 'image / video / 3D / voice workers: yes' : `image / video / 3D / voice workers: no (${torch.reason})`);
  const ninfer = ninferFor(gpu);
  if (ninfer.flavor) parts.push(`NInfer: ${ninfer.flavor.title}`);
  return parts.join('; ');
}

/**
 * Environment that points a process at the given Moon-Pie GPUs: `CUDA_VISIBLE_DEVICES` for NVIDIA, `HIP_VISIBLE_DEVICES`
 * for ROCm and `GGML_VK_VISIBLE_DEVICES` for llama.cpp's Vulkan build. Without scan data (no `state/hardware.json`)
 * the indices are NVIDIA ones, as always.
 */
export function deviceEnv(indices: readonly number[], detected: readonly DetectedGpu[], hsaOverride: string | null = null): Record<string, string> {
  const cards = indices.map((index) => detected.find((gpu) => gpu.index === index));
  if (indices.length === 0 || cards.some((card) => card === undefined)) return { CUDA_VISIBLE_DEVICES: indices.join(',') };
  const known = cards as DetectedGpu[];
  const env: Record<string, string> = {};
  const nvidia = known.filter((card) => card.vendor === 'nvidia');
  env.CUDA_VISIBLE_DEVICES = nvidia.map((card) => card.index).join(',');
  const amd = known.filter((card) => card.vendor === 'amd' && card.hip_index !== null);
  if (amd.length) {
    env.HIP_VISIBLE_DEVICES = amd.map((card) => card.hip_index).join(',');
    if (hsaOverride) env.HSA_OVERRIDE_GFX_VERSION = hsaOverride;
  }
  if (known.every((card) => card.vulkan_index !== null)) env.GGML_VK_VISIBLE_DEVICES = known.map((card) => card.vulkan_index).join(',');
  return env;
}

// ---- Reading the machine -------------------------------------------------------------------------------------------

export interface GpuScanIo {
  /** Run a program; ok false when it is missing or failed. Never a shell. */
  run(cmd: string, args: string[]): Promise<{ ok: boolean; stdout: string }>;
  /** A file's text, or null. */
  readFile(path: string): string | null;
  /** Names in a folder, or []. */
  listDir(path: string): string[];
}

export interface GpuScan {
  gpus: DetectedGpu[];
  tools: HardwareState['tools'];
  errors: string[];
}

/** `nvidia-smi --query-gpu=index,name,memory.total,pci.bus_id,compute_cap --format=csv,noheader,nounits` */
export function parseNvidiaQuery(csv: string): DetectedGpu[] {
  const out: DetectedGpu[] = [];
  for (const line of csv.split('\n')) {
    const cells = line.split(',').map((cell) => cell.trim());
    if (!/^\d+$/.test(cells[0] ?? '') || !cells[1]) continue;
    const name = cells[1];
    const cc = /^\d+\.\d+$/.test(cells[4] ?? '') ? cells[4]! : nvidiaCcFromName(name);
    out.push(DetectedGpuSchema.parse({
      index: Number(cells[0]),
      vendor: 'nvidia',
      name,
      vram_mb: Math.round(Number(cells[2]) || 0),
      pci_slot: normalizeSlot(cells[3] ?? ''),
      compute_capability: cc,
      family: nvidiaFamily(cc),
    }));
  }
  return out.sort((a, b) => a.index - b.index);
}

/** `00000000:3B:00.0` -> `0000:3b:00.0`. */
export function normalizeSlot(slot: string): string | null {
  const match = /([0-9a-f]{4,8}):([0-9a-f]{2}):([0-9a-f]{2})\.([0-7])/i.exec(slot.trim());
  if (!match) {
    const short = /^([0-9a-f]{2}):([0-9a-f]{2})\.([0-7])$/i.exec(slot.trim());
    return short ? `0000:${short[1]!.toLowerCase()}:${short[2]!.toLowerCase()}.${short[3]}` : null;
  }
  return `${match[1]!.slice(-4).toLowerCase()}:${match[2]!.toLowerCase()}:${match[3]!.toLowerCase()}.${match[4]}`;
}

/** `lspci -mm -nn -D` lines of display controllers: slot -> name. */
export function parseLspci(text: string): Map<string, { vendor: string; device: string; name: string }> {
  const out = new Map<string, { vendor: string; device: string; name: string }>();
  for (const line of text.split('\n')) {
    const fields = [...line.matchAll(/"([^"]*)"/g)].map((match) => match[1] ?? '');
    const slot = normalizeSlot(line.split(/\s+/)[0] ?? '');
    if (!slot || fields.length < 3) continue;
    if (!/vga|3d|display/i.test(fields[0] ?? '')) continue;
    const vendor = /\[([0-9a-f]{4})\]\s*$/i.exec(fields[1] ?? '')?.[1]?.toLowerCase() ?? '';
    const device = /\[([0-9a-f]{4})\]\s*$/i.exec(fields[2] ?? '')?.[1]?.toLowerCase() ?? '';
    const vendorName = (fields[1] ?? '').replace(/\s*\[[0-9a-f]{4}\]\s*$/i, '').replace(/^Advanced Micro Devices, Inc\. \[AMD\/ATI\]$/, 'AMD');
    const deviceName = (fields[2] ?? '').replace(/\s*\[[0-9a-f]{4}\]\s*$/i, '');
    out.set(slot, { vendor, device, name: `${vendorName === 'AMD' ? 'AMD' : vendorName.split(' ')[0]} ${deviceName}`.trim() });
  }
  return out;
}

export interface VulkanDevice { index: number; vendor: string; device: string; type: string; name: string }

/** `vulkaninfo --summary`: the GPU list in the order llama.cpp's Vulkan backend numbers it. */
export function parseVulkanSummary(text: string): VulkanDevice[] {
  const out: VulkanDevice[] = [];
  const blocks = text.split(/\n(?=GPU\d+:)/);
  for (const block of blocks) {
    const head = /^GPU(\d+):/m.exec(block);
    if (!head) continue;
    const field = (name: string): string => new RegExp(`^\\s*${name}\\s*=\\s*(.+)$`, 'm').exec(block)?.[1]?.trim() ?? '';
    out.push({
      index: Number(head[1]),
      vendor: field('vendorID').replace(/^0x/i, '').toLowerCase().padStart(4, '0'),
      device: field('deviceID').replace(/^0x/i, '').toLowerCase().padStart(4, '0'),
      type: field('deviceType'),
      name: field('deviceName'),
    });
  }
  return out.sort((a, b) => a.index - b.index);
}

/** `rocminfo`: the gfx names of the GPU agents, in ROCm's order. */
export function parseRocminfo(text: string): string[] {
  const out: string[] = [];
  for (const agent of text.split(/\*{5,}\s*\n\s*Agent \d+/)) {
    if (!/Device Type:\s*GPU/i.test(agent)) continue;
    const gfx = /^\s*Name:\s*(gfx[0-9a-f]+)/im.exec(agent)?.[1];
    if (gfx) out.push(gfx);
  }
  return out;
}

const readInt = (io: GpuScanIo, path: string): number | null => {
  const text = io.readFile(path);
  if (text === null) return null;
  const value = Number(text.trim());
  return Number.isFinite(value) ? value : null;
};

/**
 * Find every GPU: NVIDIA through nvidia-smi, AMD and Intel through the kernel's DRM devices (named with lspci), then
 * vulkaninfo and rocminfo to number them for llama.cpp. Read-only: nothing is loaded and no card is touched.
 */
export async function scanGpus(io: GpuScanIo, options: { nvidiaSmi?: string } = {}): Promise<GpuScan> {
  const errors: string[] = [];
  const tools: GpuScan['tools'] = { nvidia_smi: false, nvidia_driver: null, rocm: false, vulkan: false };
  let nvidia: DetectedGpu[] = [];
  const smi = options.nvidiaSmi ?? 'nvidia-smi';
  if (smi) {
    let query = await io.run(smi, ['--query-gpu=index,name,memory.total,pci.bus_id,compute_cap', '--format=csv,noheader,nounits']);
    // Drivers before 510 do not know compute_cap: ask without it.
    if (!query.ok) query = await io.run(smi, ['--query-gpu=index,name,memory.total,pci.bus_id', '--format=csv,noheader,nounits']);
    if (query.ok) {
      tools.nvidia_smi = true;
      nvidia = parseNvidiaQuery(query.stdout);
      const driver = await io.run(smi, ['--query-gpu=driver_version', '--format=csv,noheader']);
      if (driver.ok) tools.nvidia_driver = driver.stdout.trim().split('\n')[0] ?? null;
    }
  }
  const lspci = await io.run('lspci', ['-mm', '-nn', '-D']);
  const pci = lspci.ok ? parseLspci(lspci.stdout) : new Map<string, { vendor: string; device: string; name: string }>();

  // Other cards: /sys/class/drm/cardN (not cardN-HDMI-A-1 connectors).
  const others: DetectedGpu[] = [];
  const nvidiaSlots = new Set(nvidia.map((gpu) => gpu.pci_slot));
  const seenSlots = new Set<string>();
  for (const card of io.listDir('/sys/class/drm').filter((name) => /^card\d+$/.test(name)).sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)))) {
    const dir = `/sys/class/drm/${card}/device`;
    const vendorId = (io.readFile(`${dir}/vendor`) ?? '').trim().replace(/^0x/i, '').toLowerCase();
    const deviceId = (io.readFile(`${dir}/device`) ?? '').trim().replace(/^0x/i, '').toLowerCase();
    const vendor = PCI_VENDOR[vendorId] ?? 'other';
    if (vendor === 'nvidia' || vendor === 'other') {
      if (vendor === 'nvidia' && !tools.nvidia_smi) errors.push('an NVIDIA card is installed but nvidia-smi does not answer (no driver, or a reboot after a driver update is due)');
      continue;
    }
    const slot = normalizeSlot(/PCI_SLOT_NAME=(\S+)/.exec(io.readFile(`${dir}/uevent`) ?? '')?.[1] ?? '');
    if (slot && (nvidiaSlots.has(slot) || seenSlots.has(slot))) continue;
    if (slot) seenSlots.add(slot);
    const named = slot ? pci.get(slot) : undefined;
    if (vendor === 'amd') {
      const vram = readInt(io, `${dir}/mem_info_vram_total`);
      const arch = amdFromPciDevice(deviceId) ?? amdFromName(named?.name ?? '');
      const vramMb = vram === null ? 0 : Math.round(vram / 1048576);
      others.push(DetectedGpuSchema.parse({
        index: 0, vendor, name: named?.name ?? `AMD GPU ${deviceId}`, vram_mb: vramMb, pci_slot: slot, pci_device: deviceId || null,
        // An APU reserves a small carve-out (512 MB to 2 GB) and shares system RAM. Without amdgpu's VRAM file, a
        // card the tables know is taken as discrete (size unknown).
        integrated: vram !== null ? vramMb < 2048 : arch === null, gfx: arch?.gfx ?? null, family: arch?.family ?? '', sysfs: dir,
      }));
    } else {
      const discrete = intelDiscrete(deviceId);
      const lmem = readInt(io, `${dir}/lmem_total_bytes`) ?? readInt(io, `${dir}/tile0/vram0/size`);
      others.push(DetectedGpuSchema.parse({
        index: 0, vendor, name: named?.name ?? `Intel GPU ${deviceId}`, vram_mb: lmem !== null ? Math.round(lmem / 1048576) : (discrete?.vram_mb ?? 0),
        pci_slot: slot, pci_device: deviceId || null, integrated: discrete === null, family: discrete?.family ?? 'Intel graphics', sysfs: dir,
      }));
    }
  }
  others.sort((a, b) => (a.pci_slot ?? '').localeCompare(b.pci_slot ?? ''));
  let next = nvidia.length ? Math.max(...nvidia.map((gpu) => gpu.index)) + 1 : 0;
  for (const gpu of others) gpu.index = next++;
  const gpus = [...nvidia, ...others];

  // ROCm: its order of AMD GPU agents (and the real gfx names).
  const rocminfo = await io.run('rocminfo', []);
  if (rocminfo.ok) {
    tools.rocm = true;
    const agents = parseRocminfo(rocminfo.stdout);
    const amd = gpus.filter((gpu) => gpu.vendor === 'amd');
    // rocminfo lists APUs too; match by order only when the counts agree.
    if (agents.length === amd.length) amd.forEach((gpu, position) => { gpu.hip_index = position; gpu.gfx = agents[position] ?? gpu.gfx; });
    else amd.filter((gpu) => !gpu.integrated).forEach((gpu, position) => { gpu.hip_index = position; });
  } else gpus.filter((gpu) => gpu.vendor === 'amd' && !gpu.integrated).forEach((gpu, position) => { gpu.hip_index = position; });

  // Vulkan: llama.cpp's device numbers. Same vendor and device id in the same order as PCI.
  const vulkan = await io.run('vulkaninfo', ['--summary']);
  if (vulkan.ok) {
    const devices = parseVulkanSummary(vulkan.stdout).filter((device) => !/CPU/i.test(device.type));
    tools.vulkan = devices.length > 0;
    const used = new Set<number>();
    for (const gpu of [...gpus].sort((a, b) => (a.pci_slot ?? '').localeCompare(b.pci_slot ?? ''))) {
      const vendorId = Object.entries(PCI_VENDOR).find(([, name]) => name === gpu.vendor)?.[0];
      const match = devices.find((device) => !used.has(device.index) && device.vendor === vendorId && (gpu.pci_device === null || device.device === gpu.pci_device))
        ?? devices.find((device) => !used.has(device.index) && device.vendor === vendorId && device.name.toLowerCase().includes(gpu.name.toLowerCase().split(' ').slice(-1)[0] ?? ''));
      if (match) {
        used.add(match.index);
        gpu.vulkan_index = match.index;
      }
    }
  }
  return { gpus, tools, errors };
}
