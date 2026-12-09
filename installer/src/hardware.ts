import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { chooseLlamaBuild, DetectedGpuSchema, ninferForMachine, scanGpus, usableGpus, type DetectedGpu, type GpuScan, type GpuScanIo, type LlamaBuildChoice, type NinferFlavor } from '@moonpie/shared';
import { run, which, type Runner } from './util.js';

export interface Gpu {
  index: number;
  name: string;
  vram_mb: number;
  /** Board power limit in watts, when the driver reports one. */
  power_limit_w: number | null;
  temp_c: number | null;
  used_mb: number | null;
  /** Who made it; NVIDIA when unknown (synthetic machines, old answers). */
  vendor?: DetectedGpu['vendor'];
}

export interface Machine {
  os: { id: string; version: string; pretty: string; supported: boolean };
  cpu: { model: string; threads: number };
  ram_mb: number;
  ram_available_mb: number;
  swap_mb: number;
  /** Cards models may use (any maker; built-in graphics left out). */
  gpus: Gpu[];
  nvidia: { smi: string | null; driver: string | null; error: string | null };
  /**
   * Every card the scan found, with what Moon-Pie needs to choose engines (packages/shared/src/gpu-support.ts).
   * Empty for synthetic machines: then nothing is restricted by maker, as before.
   */
  detected: DetectedGpu[];
  gpu_tools: GpuScan['tools'];
  /** The llama.cpp build for this machine (CUDA, ROCm, Vulkan or CPU) and why. */
  llama_build: LlamaBuildChoice;
  /** The NInfer build the cards suit, if any. */
  ninfer: { flavor: NinferFlavor; gpus: number[] } | null;
}

const num = (text: string | undefined): number | null => {
  const value = Number((text ?? '').trim());
  return Number.isFinite(value) && (text ?? '').trim() !== '' ? value : null;
};

/** Parse `nvidia-smi --query-gpu=index,name,memory.total,power.limit,temperature.gpu,memory.used --format=csv,noheader,nounits`. */
export function parseGpuCsv(csv: string): Gpu[] {
  const gpus: Gpu[] = [];
  for (const line of csv.split('\n')) {
    const cells = line.split(',').map((cell) => cell.trim());
    const index = num(cells[0]);
    const vram = num(cells[2]);
    if (index === null || vram === null || !cells[1]) continue;
    gpus.push({ index, name: cells[1], vram_mb: Math.round(vram), power_limit_w: num(cells[3]), temp_c: num(cells[4]), used_mb: num(cells[5]) });
  }
  return gpus.sort((a, b) => a.index - b.index);
}

export function parseOsRelease(text: string): Machine['os'] {
  const fields: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const match = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (match?.[1]) fields[match[1]] = (match[2] ?? '').replace(/^"|"$/g, '');
  }
  const id = fields.ID ?? 'unknown';
  const like = (fields.ID_LIKE ?? '').split(/\s+/);
  return { id, version: fields.VERSION_ID ?? '', pretty: fields.PRETTY_NAME ?? id, supported: id === 'ubuntu' || id === 'debian' || like.includes('debian') || like.includes('ubuntu') };
}

export function parseMeminfo(text: string): { ram_mb: number; ram_available_mb: number; swap_mb: number } {
  const kb = (name: string): number => Number(new RegExp(`^${name}:\\s+(\\d+)`, 'm').exec(text)?.[1] ?? 0);
  return { ram_mb: Math.floor(kb('MemTotal') / 1024), ram_available_mb: Math.floor(kb('MemAvailable') / 1024), swap_mb: Math.floor(kb('SwapTotal') / 1024) };
}

/** GPU scan input from this machine (read-only). */
export function nodeScanIo(runner: Runner = run): GpuScanIo {
  return {
    run: async (cmd, args) => {
      const bin = which(cmd) ?? (existsSync(`/opt/rocm/bin/${cmd}`) ? `/opt/rocm/bin/${cmd}` : null);
      if (!bin) return { ok: false, stdout: '' };
      const result = await runner(bin, args, { timeoutMs: 20_000 });
      return { ok: result.ok, stdout: result.stdout };
    },
    readFile: (path) => {
      try {
        return readFileSync(path, 'utf8');
      } catch {
        return null;
      }
    },
    listDir: (path) => {
      try {
        return readdirSync(path);
      } catch {
        return [];
      }
    },
  };
}

/** Read-only scan of this machine. Never loads a model and never touches a GPU beyond `nvidia-smi`/sysfs queries. */
export async function scanMachine(runner: Runner = run, io: GpuScanIo = nodeScanIo(runner)): Promise<Machine> {
  const os = parseOsRelease(existsSync('/etc/os-release') ? readFileSync('/etc/os-release', 'utf8') : '');
  const memory = parseMeminfo(existsSync('/proc/meminfo') ? readFileSync('/proc/meminfo', 'utf8') : '');
  const processors = cpus();
  const smi = which('nvidia-smi');
  let nvidiaLive: Gpu[] = [];
  let error: string | null = null;
  if (smi) {
    const query = await runner(smi, ['--query-gpu=index,name,memory.total,power.limit,temperature.gpu,memory.used', '--format=csv,noheader,nounits'], { timeoutMs: 20_000 });
    if (query.ok) nvidiaLive = parseGpuCsv(query.stdout);
    else error = (query.stderr || query.stdout).trim().split('\n')[0] ?? 'nvidia-smi failed';
  } else error = 'nvidia-smi not found (no NVIDIA driver, or not on PATH)';
  const scan = await scanGpus(io, { nvidiaSmi: smi ?? '' });
  return machineFrom({ os, cpu: { model: processors[0]?.model ?? 'unknown', threads: processors.length }, ...memory }, scan, nvidiaLive, { smi, driver: scan.tools.nvidia_driver, error }, { cuda_toolkit: Boolean(which('nvcc') ?? (existsSync('/usr/local/cuda/bin/nvcc') ? 'nvcc' : null)) });
}

/** A machine from a GPU scan (and nvidia-smi's live readings: power, temperature, memory in use). */
export function machineFrom(
  base: Pick<Machine, 'os' | 'cpu' | 'ram_mb' | 'ram_available_mb' | 'swap_mb'>,
  scan: GpuScan,
  nvidiaLive: Gpu[] = [],
  nvidia: Machine['nvidia'] = { smi: null, driver: scan.tools.nvidia_driver, error: null },
  tools: { cuda_toolkit?: boolean } = {},
): Machine {
  const gpus: Gpu[] = usableGpus(scan.gpus).map((gpu) => {
    const live = gpu.vendor === 'nvidia' ? nvidiaLive.find((entry) => entry.index === gpu.index) : undefined;
    return { index: gpu.index, name: gpu.name, vram_mb: gpu.vram_mb, power_limit_w: live?.power_limit_w ?? null, temp_c: live?.temp_c ?? null, used_mb: live?.used_mb ?? null, vendor: gpu.vendor };
  });
  return {
    ...base,
    gpus,
    nvidia,
    detected: scan.gpus,
    gpu_tools: scan.tools,
    llama_build: chooseLlamaBuild(scan.gpus, { rocm: scan.tools.rocm, ...tools }),
    ninfer: ninferForMachine(scan.gpus),
  };
}

/** A made-up machine, for tests and for `--simulate`. */
export function syntheticMachine(gpuVramMb: number[], ramMb = 65536, name = 'Synthetic GPU'): Machine {
  return {
    os: { id: 'ubuntu', version: '24.04', pretty: 'Ubuntu 24.04 (synthetic)', supported: true },
    cpu: { model: 'synthetic', threads: 16 },
    ram_mb: ramMb,
    ram_available_mb: Math.floor(ramMb * 0.9),
    swap_mb: 0,
    gpus: gpuVramMb.map((vram, index) => ({ index, name, vram_mb: vram, power_limit_w: null, temp_c: null, used_mb: 0 })),
    nvidia: { smi: null, driver: null, error: null },
    detected: [],
    gpu_tools: { nvidia_smi: false, nvidia_driver: null, rocm: false, vulkan: false },
    llama_build: { backend: gpuVramMb.length ? 'cuda' : 'cpu', reason: 'synthetic machine', hsa_override: null, gfx_targets: [] },
    ninfer: null,
  };
}

/** A made-up machine with real card descriptions (an RX 580, a mixed rig...), for tests and `--simulate`. */
export function syntheticMachineOf(cards: Partial<DetectedGpu>[], ramMb = 65536, tools: Partial<GpuScan['tools']> = {}): Machine {
  const detected = cards.map((card, index) => DetectedGpuSchema.parse({ index, vendor: 'nvidia', name: 'Synthetic GPU', vram_mb: 0, ...card }));
  const base = syntheticMachine([], ramMb);
  return machineFrom(base, { gpus: detected, tools: { ...base.gpu_tools, ...tools }, errors: [] });
}
