import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ManagedLlmModelSchema, OffloadSchema, moeLayoutOf, offloadArgs, planOffload, type MoeLayout } from '@moonpie/shared';
import { backupInBackground, modelFiles, restoreFromBackup } from '../../src/llm/backup.js';
import { buildLlamaCommand } from '../../src/llm/command.js';
import { ggufParts, measureGguf, memAvailableMb, offloadPlanFor } from '../../src/llm/offload.js';
import { buildGguf } from '../../src/models/gguf.js';

const MIB = 1024 * 1024;

/** 40 layers of 500 MiB of experts, 3000 MiB of dense weights, a 1000 MiB input embedding and an 11 GiB table. */
function qwen4Like(): MoeLayout {
  const experts: Record<number, number> = {};
  for (let i = 0; i < 40; i += 1) experts[i] = 500 * MIB;
  return { expert_bytes_by_layer: experts, dense_bytes: 3000 * MIB, token_embd_bytes: 1000 * MIB, table_bytes: 11 * 1024 * MIB };
}

describe('split mode plan', () => {
  const config = OffloadSchema.parse({});

  it('puts the whole model on the GPU when the budget holds every expert', () => {
    const plan = planOffload({ layout: qwen4Like(), config, vram_budget_mb: 30000, runtime_mb: 2000, ram_available_mb: 100000 });
    expect(plan.cpu_moe_layers).toBe(0);
    expect(plan.expert_cache_mb).toBe(0);
    // The table still stays on the disk.
    expect(plan.all_on_gpu).toBe(false);
    expect(offloadArgs(plan)).toEqual(['--lazy-mode', 'on', '-ot', 'per_layer_token_embd=CPU']);
  });

  it('keeps the first layers\' experts off the GPU and adds a cache within a small budget', () => {
    // 12000 - 512 margin - 3000 dense - 2000 runtime = 6488 spare: cache 3072, 3416 left = 6 layers of 500.
    const plan = planOffload({ layout: qwen4Like(), config, vram_budget_mb: 12000, runtime_mb: 2000, ram_available_mb: 100000 });
    expect(plan.expert_cache_mb).toBe(3072);
    expect(plan.cpu_moe_layers).toBe(34);
    expect(plan.placement).toBe('ram');
    expect(plan.off_gpu_mb).toBe(17000);
    expect(plan.vram_mb).toBeLessThanOrEqual(12000);
    expect(offloadArgs(plan)).toEqual(['--n-cpu-moe', '34', '--moe-cache-mib', '3072', '--load-mode', 'none', '--lazy-mode', 'on', '-ot', 'per_layer_token_embd=CPU']);
  });

  it('reads the experts from the disk when free RAM cannot hold them', () => {
    const plan = planOffload({ layout: qwen4Like(), config, vram_budget_mb: 12000, runtime_mb: 2000, ram_available_mb: 20000 });
    expect(plan.placement).toBe('disk');
    expect(plan.host_ram_mb).toBe(1000);
    expect(offloadArgs(plan)).toContain('mmap');
  });

  it('uses --cpu-moe when no layer fits, and honours fixed settings', () => {
    const tight = planOffload({ layout: qwen4Like(), config, vram_budget_mb: 6000, runtime_mb: 2000, ram_available_mb: 100000 });
    expect(tight.cpu_moe_layers).toBe(40);
    expect(offloadArgs(tight)[0]).toBe('--cpu-moe');
    const fixed = planOffload({ layout: qwen4Like(), config: OffloadSchema.parse({ cpu_moe_layers: 20, expert_cache_mb: 1024, placement: 'disk' }), vram_budget_mb: 30000, runtime_mb: 2000, ram_available_mb: 100000 });
    expect([fixed.cpu_moe_layers, fixed.expert_cache_mb, fixed.placement]).toEqual([20, 1024, 'disk']);
  });

  it('leaves flags the owner set in extra_args alone', () => {
    const plan = planOffload({ layout: qwen4Like(), config, vram_budget_mb: 12000, runtime_mb: 2000, ram_available_mb: 100000 });
    expect(offloadArgs(plan, ['--n-cpu-moe', '30', '--load-mode=mmap'])).toEqual(['--moe-cache-mib', '3072', '--lazy-mode', 'on', '-ot', 'per_layer_token_embd=CPU']);
  });

  it('sorts tensors into experts, dense weights, the embedding and tables', () => {
    const layout = moeLayoutOf([
      { name: 'blk.0.ffn_up_exps.weight', bytes: 10 }, { name: 'blk.0.ffn_gate_up_exps.weight', bytes: 5 }, { name: 'blk.1.ffn_down_chexps.weight', bytes: 7 },
      { name: 'blk.0.ffn_up_shexp.weight', bytes: 3 }, { name: 'blk.0.attn_q.weight', bytes: 2 }, { name: 'token_embd.weight', bytes: 4 }, { name: 'per_layer_token_embd.weight', bytes: 9 },
    ]);
    expect(layout).toEqual({ expert_bytes_by_layer: { 0: 15, 1: 7 }, dense_bytes: 5, token_embd_bytes: 4, table_bytes: 9 });
  });
});

describe('split mode at load', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('measures a split GGUF and adds the plan to the llama-server command', async () => {
    dir = mkdtempSync(join(tmpdir(), 'offload-'));
    const meta = { 'general.architecture': 'qwen4moe', 'qwen4moe.block_count': { type: 'u32' as const, value: 2 }, 'qwen4moe.expert_count': { type: 'u32' as const, value: 4 } };
    const first = join(dir, 'M-00001-of-00002.gguf');
    writeFileSync(first, buildGguf(meta, { tensors: [{ name: 'token_embd.weight', dims: [8, 4], bytes: 128 }, { name: 'blk.0.attn_q.weight', dims: [8, 4], bytes: 128 }, { name: 'blk.0.ffn_up_exps.weight', dims: [64, 64], bytes: 16384 }, { name: 'blk.1.ffn_up_exps.weight', dims: [64, 64], bytes: 16384 }] }));
    writeFileSync(join(dir, 'M-00002-of-00002.gguf'), buildGguf(meta, { tensors: [{ name: 'per_layer_token_embd.weight', dims: [64, 64], bytes: 16384 }] }));
    expect(ggufParts(first)).toEqual([first, join(dir, 'M-00002-of-00002.gguf')]);
    const measured = await measureGguf(first);
    expect(Object.keys(measured.layout.expert_bytes_by_layer)).toEqual(['0', '1']);
    expect(measured.layout.table_bytes).toBe(16384);

    const model = ManagedLlmModelSchema.parse({ id: 'q4', type: 'llama-server', gguf: first, home: [0], vram_mb: 0, offload: {} });
    const { plan } = await offloadPlanFor(model, { ramAvailableMb: 64000 });
    expect(plan?.cpu_moe_layers).toBe(2);
    const command = buildLlamaCommand(model, { port: 9000, gpu: 0, defaultBinary: 'llama-server', offload: plan });
    expect(command.args).toEqual(expect.arrayContaining(['--cpu-moe', '--load-mode', '--lazy-mode', 'per_layer_token_embd=CPU']));
    // A CPU replica gets none of it.
    expect(buildLlamaCommand(model, { port: 9000, gpu: null, defaultBinary: 'llama-server', offload: plan }).args).not.toContain('--cpu-moe');
    // Off: no plan.
    expect((await offloadPlanFor({ ...model, offload: OffloadSchema.parse({ enabled: false }) })).plan).toBeNull();
  });

  it('reads MemAvailable', () => {
    expect(memAvailableMb(() => 'MemTotal: 100 kB\nMemAvailable:   2097152 kB\n')).toBe(2048);
    expect(memAvailableMb(() => { throw new Error('no'); })).toBeNull();
  });
});

describe('backup copy', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('copies the files to backup_dir and restores a missing one', async () => {
    dir = mkdtempSync(join(tmpdir(), 'backup-'));
    const ssd = join(dir, 'ssd');
    const hdd = join(dir, 'hdd');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(ssd);
    const first = join(ssd, 'M-00001-of-00002.gguf');
    writeFileSync(first, 'part one');
    writeFileSync(join(ssd, 'M-00002-of-00002.gguf'), 'part two');
    writeFileSync(join(ssd, 'table.gguf_file'), 'table');
    const model = ManagedLlmModelSchema.parse({ id: 'q4', type: 'llama-server', gguf: first, home: [0], backup_dir: hdd, extra_args: ['--ple', join(ssd, 'table.gguf_file')] });
    expect(modelFiles(model)).toHaveLength(3);

    let copied: string[] = [];
    await backupInBackground(model, (files) => { copied = files; });
    expect(copied).toHaveLength(3);
    expect(readFileSync(join(hdd, 'M-00002-of-00002.gguf'), 'utf8')).toBe('part two');
    // Up to date: nothing copied again.
    await backupInBackground(model, (files) => { copied = files; });
    expect(copied).toHaveLength(0);

    rmSync(join(ssd, 'M-00002-of-00002.gguf'));
    expect(await restoreFromBackup(model)).toEqual([join(ssd, 'M-00002-of-00002.gguf')]);
    expect(readFileSync(join(ssd, 'M-00002-of-00002.gguf'), 'utf8')).toBe('part two');
    expect(existsSync(join(ssd, 'M-00002-of-00002.gguf.partial'))).toBe(false);
  });
});
