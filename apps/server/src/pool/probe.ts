import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { CHILD_ENV } from '../monitor/exec.js';

export interface GpuProcess {
  pid: number;
  usedMb: number;
}

export interface GpuReading {
  index: number;
  name: string;
  totalMb: number;
  usedMb: number;
  /** Compute processes on the GPU; null when the driver does not list them. */
  processes: GpuProcess[] | null;
}

/** Where the scheduler learns what is on the GPUs. Injectable: tests and development use `FakeGpuProbe`. */
export interface GpuProbe {
  read(): Promise<GpuReading[]>;
  /** `MemAvailable` of the host in MiB, or null when unknown. */
  hostRamAvailableMb(): number | null;
}

function run(cmd: string, args: string[], timeoutMs = 8000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, env: CHILD_ENV }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
}

export function parseGpuCsv(gpuCsv: string, appsCsv: string | null): GpuReading[] {
  const byUuid = new Map<string, GpuReading>();
  const readings: GpuReading[] = [];
  for (const line of gpuCsv.split('\n')) {
    const cells = line.split(',').map((cell) => cell.trim());
    if (cells.length < 5 || !/^\d+$/.test(cells[0] ?? '')) continue;
    const reading: GpuReading = { index: Number(cells[0]), name: cells[1] ?? '', totalMb: Number(cells[3]) || 0, usedMb: Number(cells[4]) || 0, processes: appsCsv === null ? null : [] };
    readings.push(reading);
    byUuid.set(cells[2] ?? '', reading);
  }
  for (const line of (appsCsv ?? '').split('\n')) {
    const cells = line.split(',').map((cell) => cell.trim());
    const reading = byUuid.get(cells[0] ?? '');
    const pid = Number(cells[1]);
    if (!reading || !Number.isInteger(pid)) continue;
    reading.processes?.push({ pid, usedMb: Number(cells[2]) || 0 });
  }
  return readings.sort((a, b) => a.index - b.index);
}

export function memAvailableMb(): number | null {
  try {
    const match = /^MemAvailable:\s+(\d+)\s+kB/m.exec(readFileSync('/proc/meminfo', 'utf8'));
    return match ? Math.floor(Number(match[1]) / 1024) : null;
  } catch {
    return null;
  }
}

/** Reads the inventory and per-process VRAM from `nvidia-smi` (read-only queries). No GPU: an empty inventory. */
export class NvidiaSmiProbe implements GpuProbe {
  private missing = false;

  constructor(private readonly binary: () => string = () => 'nvidia-smi') {}

  async read(): Promise<GpuReading[]> {
    if (this.missing) return [];
    try {
      const gpus = await run(this.binary(), ['--query-gpu=index,name,uuid,memory.total,memory.used', '--format=csv,noheader,nounits']);
      const apps = await run(this.binary(), ['--query-compute-apps=gpu_uuid,pid,used_memory', '--format=csv,noheader,nounits']).catch(() => null);
      return parseGpuCsv(gpus, apps);
    } catch (error) {
      // No driver or no binary: a machine without GPUs. Do not spawn a failing process every tick.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.missing = true;
        return [];
      }
      // A transient failure must not look like "the GPUs are gone": the caller keeps its last reading.
      throw error;
    }
  }

  hostRamAvailableMb(): number | null {
    return memAvailableMb();
  }
}

/** A scripted machine: tests set `gpus`, `foreign` and `hostRamMb`; `usage` reports what the scheduler placed. */
export class FakeGpuProbe implements GpuProbe {
  /** Extra VRAM used by processes that are not ours, per GPU index. */
  foreign: Record<number, number> = {};
  hostRamMb: number | null = null;
  /** VRAM our own processes use per GPU (pid -> MiB), as the scheduler placed them. */
  ours: Record<number, GpuProcess[]> = {};
  reads = 0;

  constructor(public gpus: { index: number; totalMb: number; name?: string }[]) {}

  async read(): Promise<GpuReading[]> {
    this.reads += 1;
    return this.gpus.map((gpu) => {
      const foreign = this.foreign[gpu.index] ?? 0;
      const ours = this.ours[gpu.index] ?? [];
      const processes: GpuProcess[] = [...ours, ...(foreign > 0 ? [{ pid: 1, usedMb: foreign }] : [])];
      return { index: gpu.index, name: gpu.name ?? 'Fake GPU', totalMb: gpu.totalMb, usedMb: processes.reduce((sum, entry) => sum + entry.usedMb, 0), processes };
    });
  }

  hostRamAvailableMb(): number | null {
    return this.hostRamMb;
  }
}
