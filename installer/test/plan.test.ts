import { describe, expect, it } from 'vitest';
import { planLlmFrom, proposePlan, tuneLlm, type PlanGenerator } from '../src/plan.js';
import { pickVariant } from '../src/catalog.js';
import { catalog, GB, MACHINES } from './helpers.js';

const standard = catalog.llm.find((entry) => entry.id === 'qwen3.8-27b')!;
const uncensored = catalog.llm.find((entry) => entry.id === 'qwen3.8-27b-uncensored')!;
const generators: PlanGenerator[] = catalog.generators.filter((model) => !model.alternative_of).map((model) => ({ id: model.id, group: model.group, vram_mb: model.vram_mb, min_gpu_vram_mb: model.min_gpu_vram_mb, gpus: model.gpus, borrows: model.borrows }));

function planFor(machine: keyof typeof MACHINES, withUncensored = true) {
  const gpus = MACHINES[machine].gpus;
  const biggest = gpus.length > 0 ? Math.max(...gpus.map((gpu) => gpu.vram_mb)) : 0;
  const llms = [standard, ...(withUncensored ? [uncensored] : [])].map((entry) => {
    const variant = pickVariant(entry, biggest) ?? [...entry.variants].sort((a, b) => a.file.size_bytes - b.file.size_bytes)[0]!;
    return planLlmFrom(entry, variant.id, ['mmproj']);
  });
  return proposePlan({ gpus, ram_mb: MACHINES[machine].ram_mb, llms, generators });
}

/** Invariants that must hold on every machine. */
function checkInvariants(machine: keyof typeof MACHINES): void {
  const plan = planFor(machine);
  const sizes = new Map(MACHINES[machine].gpus.map((gpu) => [gpu.index, gpu.vram_mb]));
  for (const [id, placement] of [...Object.entries(plan.llm), ...Object.entries(plan.generators)]) {
    for (const gpu of [...placement.home, ...placement.eligible]) expect(sizes.has(gpu), `${machine}/${id}: GPU ${gpu} exists`).toBe(true);
    for (const gpu of placement.home) expect(placement.eligible.includes(gpu) || placement.eligible.length === 0, `${machine}/${id}: home is eligible`).toBe(true);
    expect(new Set(placement.eligible).size, `${machine}/${id}: no duplicate eligible GPU`).toBe(placement.eligible.length);
    if (!placement.fits) expect(placement.home).toEqual([]);
  }
  for (const model of generators) {
    const placement = plan.generators[model.id]!;
    // A model is never placed on a card that is too small for it.
    for (const gpu of placement.eligible) expect(sizes.get(gpu)! >= model.min_gpu_vram_mb, `${machine}/${model.id} on GPU ${gpu}`).toBe(true);
    for (const [gpu, mb] of Object.entries(placement.vram_mb_by_gpu)) expect(mb).toBeLessThanOrEqual(sizes.get(Number(gpu))!);
  }
  for (const [id, placement] of Object.entries(plan.llm)) {
    if (!placement.tuning || placement.home.length === 0) continue;
    expect(placement.tuning.vram_mb, `${machine}/${id}: reserved VRAM fits the card`).toBeLessThanOrEqual(sizes.get(placement.home[0]!)!);
    expect(placement.tuning.parallel).toBeGreaterThanOrEqual(1);
    expect(placement.tuning.max_replicas).toBeLessThanOrEqual(Math.max(1, sizes.size));
  }
}

describe('GPU home proposal', () => {
  it.each(Object.keys(MACHINES) as (keyof typeof MACHINES)[])('keeps its invariants on %s', (machine) => checkInvariants(machine));

  it('no GPU: the LLM runs on the CPU and every generator is left out', () => {
    const plan = planFor('none');
    expect(plan.gpus).toEqual([]);
    expect(plan.llm['qwen3.8-27b']).toMatchObject({ home: [], fits: true });
    expect(plan.llm['qwen3.8-27b']!.tuning).toMatchObject({ parallel: 1, max_replicas: 1, vram_mb: 0 });
    expect(Object.values(plan.generators).every((placement) => !placement.fits)).toBe(true);
    expect(plan.warnings.join('\n')).toMatch(/No GPU was found/);
  });

  it('1 x 8 GB: a small quantisation, one short slot, only the small generators', () => {
    expect(pickVariant(standard, 8 * GB)?.id).toBe('IQ2_XXS');
    const plan = planFor('one8');
    expect(plan.llm['qwen3.8-27b']).toMatchObject({ home: [0], fits: true });
    expect(plan.llm['qwen3.8-27b']!.tuning).toMatchObject({ parallel: 1, max_replicas: 1 });
    expect(plan.llm['qwen3.8-27b']!.tuning!.ctx_per_slot).toBeLessThanOrEqual(8192);
    // The uncensored model has no file small enough.
    expect(plan.llm['qwen3.8-27b-uncensored']!.fits).toBe(false);
    expect(plan.generators.cutout).toMatchObject({ home: [0], fits: true });
    expect(plan.generators['sound-sa3']).toMatchObject({ home: [0], fits: true });
    for (const id of ['image', '3d', 'sound', 'video', 'avatar', 'voice']) expect(plan.generators[id]!.fits, id).toBe(false);
  });

  it('1 x 24 GB: everything is at home on GPU 0 and takes turns; video does not fit', () => {
    const plan = planFor('one24');
    expect(plan.llm['qwen3.8-27b']!.home).toEqual([0]);
    for (const id of ['image', 'cutout', '3d', 'sound', 'sound-sa3']) expect(plan.generators[id], id).toMatchObject({ home: [0], fits: true });
    expect(plan.generators.video!.fits).toBe(false);
    expect(plan.video).toBeNull();
    expect(plan.generators.voice).toMatchObject({ home: [], eligible: [0], fits: true });
    expect(plan.llm['qwen3.8-27b']!.tuning!.max_replicas).toBe(1);
    expect(plan.warnings.join('\n')).toMatch(/take turns/);
  });

  it('2 x 24 GB: LLM on GPU 0, generators on GPU 1, the LLM may borrow GPU 1', () => {
    const plan = planFor('two24');
    expect(plan.llm['qwen3.8-27b']).toMatchObject({ home: [0], eligible: [0, 1] });
    expect(plan.llm['qwen3.8-27b']!.tuning!.max_replicas).toBe(2);
    for (const id of ['image', 'cutout', '3d', 'sound', 'sound-sa3']) expect(plan.generators[id]!.home, id).toEqual([1]);
    // Generators may fall back to the LLM's card, but only after their own.
    expect(plan.generators.image!.eligible).toEqual([1, 0]);
    // A pair would need the LLM's card, and one 24 GB card is too small for a solo run.
    expect(plan.generators.video!.fits).toBe(false);
  });

  it('4 x 32 GB (this machine): 0 LLM, 1 3D, 2 image + cutout, 3 sound; video pair 2 + 1', () => {
    const plan = planFor('four32');
    expect(plan.gpus.map((gpu) => gpu.homes)).toEqual([['qwen3.8-27b', 'qwen3.8-27b-uncensored'], ['3d'], ['image', 'cutout'], ['sound', 'sound-sa3']]);
    expect(plan.video).toEqual({ pairs: [[2, 1]], solo_after_s: 180 });
    expect(plan.generators.video).toMatchObject({ home: [], eligible: [2, 1], fits: true });
    expect(plan.generators.avatar!.eligible.slice(0, 2)).toEqual([1, 2]);
    expect(plan.llm['qwen3.8-27b']!.tuning).toMatchObject({ ctx_per_slot: 32768, parallel: 4, max_replicas: 3 });
    expect(plan.llm['qwen3.8-27b-uncensored']).toMatchObject({ home: [0], eligible: [0] });
    expect(plan.generators['3d']!.eligible[0]).toBe(1);
    expect(plan.generators['3d']!.eligible.at(-1)).toBe(0);
  });

  it('4 x 32 GB with an external reservation keeps the LLM off that card until last', () => {
    const gpus = MACHINES.four32.gpus;
    const plan = proposePlan({ gpus, ram_mb: 252 * GB, llms: [planLlmFrom(standard, 'Q4_K_M', [])], generators, externals: [{ id: 'openjev', gpu: 3, vram_mb: 6400 }] });
    expect(plan.llm['qwen3.8-27b']!.eligible).toEqual([0, 1, 2, 3]);
    expect(plan.gpus[3]!.homes).toContain('openjev (external)');
    expect(plan.generators.sound!.home).toEqual([3]);
  });

  it('8 x 80 GB: four spare cards, the LLM scales onto them first, video pairs two spares', () => {
    const plan = planFor('eight80');
    expect(plan.gpus.filter((gpu) => gpu.spare).map((gpu) => gpu.index)).toEqual([4, 5, 6, 7]);
    expect(plan.llm['qwen3.8-27b']!.eligible.slice(0, 5)).toEqual([0, 4, 5, 6, 7]);
    expect(plan.llm['qwen3.8-27b']!.tuning!.max_replicas).toBe(5);
    expect(plan.video!.pairs).toEqual([[4, 5]]);
    expect(plan.generators['3d']!.vram_mb_by_gpu).toEqual({});
    expect(plan.warnings).toEqual([]);
  });

  it('honours a home chosen by the user and reports one that does not exist', () => {
    const gpus = MACHINES.four32.gpus;
    const llms = [planLlmFrom(standard, 'Q4_K_M', [])];
    const plan = proposePlan({ gpus, ram_mb: 252 * GB, llms, generators, overrides: { image: [3], sound: [9] } });
    expect(plan.generators.image!.home).toEqual([3]);
    expect(plan.generators.image!.eligible[0]).toBe(3);
    expect(plan.warnings.join('\n')).toMatch(/sound: a chosen home GPU does not exist/);
  });

  it('tunes slots to the card', () => {
    const need = planLlmFrom(standard, 'Q4_K_M', ['mmproj']);
    expect(tuneLlm(need, 24 * GB, 1, 0)).toMatchObject({ ctx_per_slot: 32768, parallel: 2, max_replicas: 1 });
    expect(tuneLlm(need, 20 * GB, 1, 0)).toMatchObject({ ctx_per_slot: 8192, parallel: 1 });
    expect(tuneLlm(need, 32 * GB, 3, 0)).toMatchObject({ ctx_per_slot: 32768, parallel: 4, max_replicas: 3 });
    expect(tuneLlm(need, 80 * GB, 8, 4).max_replicas).toBe(5);
    expect(tuneLlm(need, 48 * GB, 1, 0).parallel).toBe(4);
  });
});
