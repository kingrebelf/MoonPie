import { existsSync, readFileSync, statSync } from 'node:fs';
import { estimateVram, moeLayoutOf, planOffload, splitPart, type ManagedLlmModel, type MoeLayout, type OffloadPlan } from '@moonpie/shared';
import { readGgufFile, summarizeGguf, tensorBytes, type GgufSummary } from '../models/gguf.js';

/**
 * Split mode at load time (docs/OFFLOAD.md): measure the GGUF's tensors (all split parts), read the free RAM, and plan
 * where the experts go (`planOffload` in @moonpie/shared).
 */

/** Every part of a split GGUF (`-00001-of-00002.gguf`), or the file alone. */
export function ggufParts(gguf: string): string[] {
  const part = splitPart(gguf);
  if (!part) return [gguf];
  const stem = gguf.replace(/-\d{5}-of-\d{5}\.gguf$/i, '');
  const count = String(part.count).padStart(5, '0');
  return Array.from({ length: part.count }, (_, i) => `${stem}-${String(i + 1).padStart(5, '0')}-of-${count}.gguf`);
}

interface Measured {
  key: string;
  layout: MoeLayout;
  summary: GgufSummary;
}
const cache = new Map<string, Measured>();

/** The layout of a model's GGUF and the summary of its first part. Cached by path, size and mtime. */
export async function measureGguf(gguf: string): Promise<Measured> {
  const parts = ggufParts(gguf);
  const key = parts.map((file) => {
    const stats = statSync(file);
    return `${file}:${stats.size}:${stats.mtimeMs}`;
  }).join('|');
  const hit = cache.get(gguf);
  if (hit && hit.key === key) return hit;
  const tensors: { name: string; bytes: number }[] = [];
  let summary: GgufSummary | null = null;
  for (const file of parts) {
    const header = await readGgufFile(file, { tensors: true, max: 256 * 1024 * 1024 });
    if (!summary) summary = summarizeGguf(header);
    for (const tensor of header.tensors ?? []) tensors.push({ name: tensor.name, bytes: tensorBytes(tensor) ?? 0 });
  }
  const measured: Measured = { key, layout: moeLayoutOf(tensors), summary: summary! };
  cache.set(gguf, measured);
  return measured;
}

/** MemAvailable from /proc/meminfo in MiB; null off Linux. */
export function memAvailableMb(read: (path: string) => string = (path) => readFileSync(path, 'utf8')): number | null {
  try {
    const match = /^MemAvailable:\s+(\d+)\s+kB/m.exec(read('/proc/meminfo'));
    return match ? Math.floor(Number(match[1]) / 1024) : null;
  } catch {
    return null;
  }
}

/**
 * Is the file on a spinning disk? Linux only: the device's `queue/rotational` (a partition's is its disk's). Null
 * when it cannot be told (another OS, a network or virtual file system).
 */
export function onRotationalDisk(file: string): boolean | null {
  try {
    const dev = statSync(file).dev;
    // Linux packs major/minor into st_dev (glibc gnu_dev_major/minor; the high bits beyond 32 are not used here).
    const major = (dev >>> 8) & 0xfff;
    const minor = (dev & 0xff) | ((dev >>> 12) & 0xfff00);
    for (const path of [`/sys/dev/block/${major}:${minor}/queue/rotational`, `/sys/dev/block/${major}:${minor}/../queue/rotational`]) {
      if (existsSync(path)) return readFileSync(path, 'utf8').trim() === '1';
    }
    return null;
  } catch {
    return null;
  }
}

/** Bytes of the files loaded beside the model (mmproj, draft) that also take VRAM. */
function besideBytes(model: ManagedLlmModel): number {
  let bytes = 0;
  for (const file of [model.mmproj, model.draft && model.draft.enabled !== false ? model.draft.model : undefined]) {
    if (!file) continue;
    try {
      bytes += statSync(file).size;
    } catch {
      // Missing: llama-server reports it.
    }
  }
  return bytes;
}

/**
 * The split-mode plan for one load of a model on a GPU, or null when split mode is off or the file has no experts.
 * Never throws: a file that cannot be measured loads the usual way, and the reason is in `error`.
 */
export async function offloadPlanFor(model: ManagedLlmModel, options: { ramAvailableMb?: number | null } = {}): Promise<{ plan: OffloadPlan | null; error?: string; warnings: string[] }> {
  const warnings: string[] = [];
  if (!model.offload || !model.offload.enabled) return { plan: null, warnings };
  let measured: Measured;
  try {
    measured = await measureGguf(model.gguf);
  } catch (error) {
    return { plan: null, error: `split mode is off for this load: ${(error as Error).message}`, warnings };
  }
  if (Object.keys(measured.layout.expert_bytes_by_layer).length === 0 && measured.layout.table_bytes === 0) {
    return { plan: null, error: 'split mode is off for this load: the model has no experts', warnings };
  }
  const s = measured.summary;
  const runtime = estimateVram({
    file_bytes: 0,
    token_embd_bytes: 0,
    extra_bytes: besideBytes(model),
    block_count: s.block_count, kv_layers: s.kv_layers, head_count: s.head_count, head_count_kv: s.head_count_kv,
    key_length: s.key_length, value_length: s.value_length, embedding_length: s.embedding_length, vocab_size: s.vocab_size,
    sliding_window: s.sliding_window, swa_layers: s.swa_layers, full_attention_interval: s.full_attention_interval,
    ssm_inner_size: s.ssm_inner_size, ssm_state_size: s.ssm_state_size, ssm_conv_kernel: s.ssm_conv_kernel,
    ssm_group_count: s.ssm_group_count, nextn_predict_layers: s.nextn_predict_layers,
  }, { ctx_per_slot: model.ctx_per_slot, parallel: model.parallel, ctx_total: model.ctx_total ?? null, kv_type: model.kv_cache_type });
  const plan = planOffload({
    layout: measured.layout,
    config: model.offload,
    vram_budget_mb: model.vram_mb,
    runtime_mb: runtime.total_mb,
    ram_available_mb: options.ramAvailableMb === undefined ? memAvailableMb() : options.ramAvailableMb,
  });
  if (plan.placement === 'disk' && plan.cpu_moe_layers > 0 && onRotationalDisk(model.gguf) === true) {
    warnings.push(`${model.gguf} is on a spinning disk: experts read from it will be very slow. Keep the model on an SSD (a backup copy can stay on the HDD with backup_dir).`);
  }
  if (plan.lazy_tables && onRotationalDisk(model.gguf) === true) {
    warnings.push(`${model.gguf} is on a spinning disk: its per-layer tables are read row by row on every token. Keep the model on an SSD.`);
  }
  return { plan, warnings };
}
