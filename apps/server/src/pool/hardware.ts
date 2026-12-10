/**
 * Which GPUs this machine has and what each can run (docs/GPU-SUPPORT.md). The installer writes the scan to
 * `<home>/state/hardware.json`; Settings → Hardware → Re-scan writes it again after a card swap. Without that file
 * the pool behaves as it always did: NVIDIA cards through `nvidia-smi`, every worker eligible everywhere.
 */
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  chooseLlamaBuild, HardwareStateSchema, ninferFor, scanGpus,
  type DetectedGpu, type GpuScanIo, type HardwareState,
} from '@moonpie/shared';
import { CHILD_ENV } from '../monitor/exec.js';
import { writeFileAtomic } from '../util/misc.js';
import { memAvailableMb, NvidiaSmiProbe, type GpuProbe, type GpuReading } from './probe.js';

export const hardwareStatePath = (home: string): string => join(home, 'state', 'hardware.json');

/** The saved scan, or null when there is none (an install from before this file existed) or it cannot be read. */
export function readHardwareState(home: string): HardwareState | null {
  const file = hardwareStatePath(home);
  if (!existsSync(file)) return null;
  try {
    return HardwareStateSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return null;
  }
}

export function writeHardwareState(home: string, state: HardwareState): void {
  writeFileAtomic(hardwareStatePath(home), `${JSON.stringify(state, null, 2)}\n`);
}

/** Read-only probes of this machine: nvidia-smi, lspci, vulkaninfo, rocminfo and sysfs. Never a shell. */
export function serverScanIo(): GpuScanIo {
  const locate = (cmd: string): string | null => {
    for (const dir of [...(process.env.PATH ?? '').split(':'), '/opt/rocm/bin', '/usr/bin', '/usr/sbin']) {
      if (dir && existsSync(join(dir, cmd))) return join(dir, cmd);
    }
    return null;
  };
  return {
    run: (cmd, args) =>
      new Promise((resolve) => {
        const bin = cmd.startsWith('/') ? cmd : locate(cmd);
        if (!bin) return resolve({ ok: false, stdout: '' });
        execFile(bin, args, { timeout: 20_000, maxBuffer: 4 * 1024 * 1024, env: CHILD_ENV }, (error, stdout) => resolve({ ok: !error, stdout: String(stdout ?? '') }));
      }),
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

/** Which GPU family a llama-server was built for, from the ggml libraries beside it; null when it cannot tell. */
export function llamaBackendOf(binary: string | null | undefined): HardwareState['llm_backend'] {
  if (!binary) return null;
  try {
    const names = readdirSync(dirname(realpathSync(binary)));
    if (names.some((name) => name.startsWith('libggml-cuda'))) return 'cuda';
    if (names.some((name) => name.startsWith('libggml-hip'))) return 'rocm';
    if (names.some((name) => name.startsWith('libggml-vulkan'))) return 'vulkan';
  } catch {
    // Not there, or not readable: unknown.
  }
  return null;
}

/**
 * A fresh scan. The llama.cpp build is what is installed (the previous scan, else the libraries beside the binary),
 * never a guess; `wanted` says which build the cards found now would need, so the page can say when they differ.
 */
export async function rescanHardware(
  previous: HardwareState | null,
  options: { nvidiaSmi: string; llamaBinary?: string | null; io?: GpuScanIo; now?: Date },
): Promise<{ state: HardwareState; wanted: ReturnType<typeof chooseLlamaBuild> }> {
  const scan = await scanGpus(options.io ?? serverScanIo(), { nvidiaSmi: options.nvidiaSmi });
  const wanted = chooseLlamaBuild(scan.gpus, { rocm: scan.tools.rocm });
  const state = HardwareStateSchema.parse({
    scanned_at: (options.now ?? new Date()).toISOString(),
    gpus: scan.gpus,
    tools: scan.tools,
    llm_backend: llamaBackendOf(options.llamaBinary) ?? previous?.llm_backend ?? null,
    hsa_override: previous?.hsa_override ?? wanted.hsa_override,
    // The NInfer build stays what was installed; a card it cannot run on simply drops out of ninferGpus().
    ninfer_flavor: previous?.ninfer_flavor ?? null,
    auto_disabled: {},
    errors: scan.errors,
  });
  return { state, wanted };
}

/** Cards an NInfer model may use: those the installed NInfer build has kernels for. */
export function ninferGpus(state: HardwareState): number[] {
  return state.gpus.filter((gpu) => !gpu.integrated && ninferFor(gpu).flavor !== null && (state.ninfer_flavor === null || ninferFor(gpu).flavor?.id === state.ninfer_flavor)).map((gpu) => gpu.index);
}

function readNumber(io: Pick<GpuScanIo, 'readFile'>, path: string): number | null {
  const text = io.readFile(path);
  const value = text === null ? NaN : Number(text.trim());
  return Number.isFinite(value) ? value : null;
}

/**
 * The pool's probe on a machine with non-NVIDIA cards: nvidia-smi for NVIDIA, sysfs for AMD (`mem_info_vram_*`), and
 * the scanned size for Intel (no per-process figures there: the scheduler then counts only what it placed itself).
 */
export class MultiVendorProbe implements GpuProbe {
  private readonly nvidia: NvidiaSmiProbe;

  constructor(private readonly state: () => HardwareState | null, nvidiaSmi: () => string, private readonly io: Pick<GpuScanIo, 'readFile'> = serverScanIo()) {
    this.nvidia = new NvidiaSmiProbe(nvidiaSmi);
  }

  async read(): Promise<GpuReading[]> {
    const state = this.state();
    const others = (state?.gpus ?? []).filter((gpu) => gpu.vendor !== 'nvidia' && !gpu.integrated);
    const hasNvidia = !state || state.gpus.some((gpu) => gpu.vendor === 'nvidia');
    const nvidia = hasNvidia ? await this.nvidia.read() : [];
    return [...nvidia, ...others.map((gpu) => this.readOther(gpu))].sort((a, b) => a.index - b.index);
  }

  private readOther(gpu: DetectedGpu): GpuReading {
    const total = gpu.sysfs ? readNumber(this.io, join(gpu.sysfs, 'mem_info_vram_total')) : null;
    const used = gpu.sysfs ? readNumber(this.io, join(gpu.sysfs, 'mem_info_vram_used')) : null;
    return {
      index: gpu.index,
      name: gpu.name,
      totalMb: total !== null ? Math.floor(total / 1048576) : gpu.vram_mb,
      usedMb: used !== null ? Math.floor(used / 1048576) : 0,
      processes: null,
    };
  }

  hostRamAvailableMb(): number | null {
    return memAvailableMb();
  }
}

/** True when the saved scan has a card that is not NVIDIA, so nvidia-smi alone would miss it. */
export function needsMultiVendorProbe(state: HardwareState | null): boolean {
  return state !== null && state.gpus.some((gpu) => gpu.vendor !== 'nvidia' && !gpu.integrated);
}
