import { readFileSync, statfsSync } from 'node:fs';
import type { HardwareProfile, PoolSnapshot } from '@moonpie/shared';
import type { AppContext } from '../context.js';
import { monitorHooks } from '../monitor/hooks.js';

function memInfo(): { total: number | null; available: number | null } {
  try {
    const text = readFileSync('/proc/meminfo', 'utf8');
    const get = (name: string): number | null => {
      const match = new RegExp(`^${name}:\\s+(\\d+)\\s+kB`, 'm').exec(text);
      return match ? Math.floor(Number(match[1]) / 1024) : null;
    };
    return { total: get('MemTotal'), available: get('MemAvailable') };
  } catch {
    return { total: null, available: null };
  }
}

export interface HardwareHooks {
  /** Free and total bytes of the disk holding `dir` (tests). */
  disk?: (dir: string) => { free: number; total: number } | null;
}

function diskOf(dir: string): { free: number; total: number } | null {
  try {
    const stat = statfsSync(dir);
    return { free: Number(stat.bavail) * Number(stat.bsize), total: Number(stat.blocks) * Number(stat.bsize) };
  } catch {
    return null;
  }
}

const gbWord = (mb: number): string => {
  const gb = mb / 1024;
  return Number.isInteger(Math.round(gb)) && Math.abs(gb - Math.round(gb)) < 0.6 ? `${Math.round(gb)} GB` : `${gb.toFixed(1)} GB`;
};

/** "4 × 32 GB", "2 × 24 GB + 1 × 12 GB", "no GPU". */
export function hardwareSummary(gpus: readonly { vram_total_mb: number }[]): string {
  if (gpus.length === 0) return 'no GPU';
  const counts = new Map<string, number>();
  for (const gpu of gpus) counts.set(gbWord(gpu.vram_total_mb), (counts.get(gbWord(gpu.vram_total_mb)) ?? 0) + 1);
  return [...counts.entries()].map(([size, n]) => `${n} × ${size}`).join(' + ');
}

/**
 * What models can use on this server, from the pool's own view (`GET /api/pool`'s snapshot: sizes, reservations,
 * foreign use, residents): the library never probes the GPUs itself. Without the pool extension (a bare core in
 * tests) the GPU sizes of `config.pool.gpus` stand in, with no live data.
 */
export function hardwareProfile(ctx: AppContext, hooks: HardwareHooks = {}): HardwareProfile {
  const settings = ctx.config.settings.models;
  let snapshot: PoolSnapshot | null = null;
  try {
    snapshot = monitorHooks(ctx).pool?.() ?? null;
  } catch {
    snapshot = null;
  }
  const mem = memInfo();
  let source: HardwareProfile['source'] = 'none';
  let gpus: HardwareProfile['gpus'] = [];
  if (snapshot && snapshot.gpus.length > 0) {
    source = 'pool';
    gpus = snapshot.gpus.map((gpu) => ({
      index: gpu.index,
      name: gpu.name,
      vram_total_mb: gpu.vram_total_mb,
      vram_free_mb: gpu.vram_free_mb ?? Math.max(0, gpu.vram_total_mb - gpu.vram_reserved_mb),
      draining: gpu.draining,
      residents: (gpu.reservations ?? []).map((entry) => ({ replica: entry.replica, model: entry.model, vram_mb: entry.vram_mb })),
    }));
  } else if (ctx.config.value.pool.gpus.length > 0) {
    source = 'config';
    gpus = ctx.config.value.pool.gpus.map((gpu) => ({ index: gpu.index, name: gpu.name ?? `GPU ${gpu.index}`, vram_total_mb: gpu.vram_mb, vram_free_mb: gpu.vram_mb, draining: false, residents: [] }));
  }
  const disk = (hooks.disk ?? diskOf)(ctx.paths.models);
  return {
    source,
    gpus,
    gpu_count: gpus.length,
    summary: hardwareSummary(gpus),
    host: {
      ram_total_mb: mem.total,
      ram_available_mb: snapshot?.host?.ram_available_mb ?? mem.available,
      ram_reserve_mb: snapshot?.host?.ram_reserve_mb ?? 4096,
    },
    disk: { models_dir: ctx.paths.models, free_bytes: disk?.free ?? null, total_bytes: disk?.total ?? null, reserve_bytes: settings.disk_reserve_mb * 1024 * 1024 },
    split_allowed: false,
    split_note: 'Moon-Pie runs each LLM replica on one GPU (CUDA_VISIBLE_DEVICES holds one card), so the fit check sizes a model for one GPU. A model too big for one card can be given several home GPUs with `split_gpus` on (Settings: the model\'s entry): one replica then spans all of them, and it holds them all while loaded.',
    defaults: { ctx_per_slot: settings.default_ctx_per_slot, parallel: settings.default_parallel, kv_type: settings.default_kv_type },
    reserve_mb: settings.gpu_reserve_mb,
  };
}

/** The fit estimator's view of a profile. */
export { fitHardwareOf as fitHardware } from '@moonpie/shared';
