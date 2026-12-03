import { existsSync, readFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { run, which, type Runner } from './util.js';

export interface Gpu {
  index: number;
  name: string;
  vram_mb: number;
  /** Board power limit in watts, when the driver reports one. */
  power_limit_w: number | null;
  temp_c: number | null;
  used_mb: number | null;
}

export interface Machine {
  os: { id: string; version: string; pretty: string; supported: boolean };
  cpu: { model: string; threads: number };
  ram_mb: number;
  ram_available_mb: number;
  swap_mb: number;
  gpus: Gpu[];
  nvidia: { smi: string | null; driver: string | null; error: string | null };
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

/** Read-only scan of this machine. Never loads a model and never touches a GPU beyond `nvidia-smi` queries. */
export async function scanMachine(runner: Runner = run): Promise<Machine> {
  const os = parseOsRelease(existsSync('/etc/os-release') ? readFileSync('/etc/os-release', 'utf8') : '');
  const memory = parseMeminfo(existsSync('/proc/meminfo') ? readFileSync('/proc/meminfo', 'utf8') : '');
  const processors = cpus();
  const smi = which('nvidia-smi');
  let gpus: Gpu[] = [];
  let driver: string | null = null;
  let error: string | null = null;
  if (smi) {
    const query = await runner(smi, ['--query-gpu=index,name,memory.total,power.limit,temperature.gpu,memory.used', '--format=csv,noheader,nounits'], { timeoutMs: 20_000 });
    if (query.ok) gpus = parseGpuCsv(query.stdout);
    else error = (query.stderr || query.stdout).trim().split('\n')[0] ?? 'nvidia-smi failed';
    const version = await runner(smi, ['--query-gpu=driver_version', '--format=csv,noheader'], { timeoutMs: 20_000 });
    if (version.ok) driver = version.stdout.trim().split('\n')[0] ?? null;
  } else error = 'nvidia-smi not found (no NVIDIA driver, or not on PATH)';
  return { os, cpu: { model: processors[0]?.model ?? 'unknown', threads: processors.length }, ...memory, gpus, nvidia: { smi, driver, error } };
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
  };
}
