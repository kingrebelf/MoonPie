import { describe, expect, it } from 'vitest';
import { PreloadConfigSchema } from '@moonpie/shared';
import { computeBudget, estimateLoadS, floorMb, planFit, rankModels, releaseOrder, type PlanModel } from '../../src/preload/budget.js';
import { admissibleRamMb, committedRamMb, modelRamNeedMb, ramAdmits, ramShortfallMb } from '../../src/pool/ram.js';

const GB = 1024;
const model = (id: string, sizeGb: number, extra: Partial<PlanModel> = {}): PlanModel => ({
  id, label: id, kind: extra.isLlm === false ? 'image' : 'llm', isLlm: true, isDefault: false, home: false, lastUsedAt: null,
  sizeMb: sizeGb * GB, pinSupported: true, current: 'off', ...extra,
});

describe('priority order', () => {
  const models = [
    model('gen-old', 10, { isLlm: false, pinSupported: false, lastUsedAt: 100 }),
    model('gen-home', 10, { isLlm: false, pinSupported: false, home: true, lastUsedAt: 50 }),
    model('llm-b', 10, { lastUsedAt: 10 }),
    model('gen-new', 10, { isLlm: false, pinSupported: false, lastUsedAt: 900 }),
    model('llm-default', 10, { isDefault: true, lastUsedAt: 1 }),
    model('llm-c', 10, { lastUsedAt: 500 }),
  ];
  it('puts the default LLM first, then LLMs by recent use, then resident generators, then the rest by recent use', () => {
    expect(rankModels(models, []).map((m) => m.id)).toEqual(['llm-default', 'llm-c', 'llm-b', 'gen-home', 'gen-new', 'gen-old']);
  });
  it('follows the owner order first', () => {
    expect(rankModels(models, ['gen-old', 'llm-b']).map((m) => m.id)).toEqual(['gen-old', 'llm-b', 'llm-default', 'llm-c', 'gen-home', 'gen-new']);
  });
});

describe('floor', () => {
  const floor = PreloadConfigSchema.parse({}).floor;
  it('is the larger of the absolute and the percentage floor', () => {
    expect(floorMb(257_000, floor)).toBe(25_700);
    expect(floorMb(64_000, floor)).toBe(24_576);
    expect(floorMb(100_000, { min_free_mb: 0, min_free_pct: 0 })).toBe(0);
  });
});

describe('budget', () => {
  const base = { totalMb: 256 * GB, availableMb: 170 * GB, pinnedMb: 0, floorMb: 26 * GB, reserveMb: 4 * GB, headroomMb: 62 * GB, committedMb: 0, tmpfsFreeMb: 126 * GB, pinMaxMb: 0 };
  it('keeps the floor, the headroom and what is in use out of the pin budget, not out of the warm budget', () => {
    const budget = computeBudget(base);
    expect(budget.baseUsedMb).toBe(86 * GB);
    expect(budget.pinBudgetMb).toBe((256 - 86 - 26 - 62) * GB);
    expect(budget.warmBudgetMb).toBe((256 - 86 - 26) * GB);
  });
  it('counts our own pins as ours to plan with, and caps pins by the tmpfs and pin.max_mb', () => {
    const withPins = computeBudget({ ...base, availableMb: 150 * GB, pinnedMb: 20 * GB });
    expect(withPins.baseUsedMb).toBe(86 * GB);
    expect(withPins.pinnableMb).toBe(withPins.pinBudgetMb - 20 * GB);
    expect(computeBudget({ ...base, tmpfsFreeMb: 10 * GB }).pinBudgetMb).toBe(10 * GB);
    expect(computeBudget({ ...base, pinMaxMb: 5 * GB }).pinBudgetMb).toBe(5 * GB);
  });
  it('takes the larger of the floor and the pool reserve, and what the pool promised to live replicas', () => {
    expect(computeBudget({ ...base, floorMb: 0, reserveMb: 30 * GB }).warmBudgetMb).toBe((256 - 86 - 30) * GB);
    expect(computeBudget({ ...base, committedMb: 16 * GB }).baseUsedMb).toBe(102 * GB);
  });
  it('never goes negative', () => {
    const budget = computeBudget({ ...base, availableMb: 10 * GB });
    expect(budget.pinBudgetMb).toBe(0);
    expect(budget.warmBudgetMb).toBe(0);
  });
});

describe('planner: preload everything that fits', () => {
  const budget = { baseUsedMb: 86 * GB, pinBudgetMb: 40 * GB, warmBudgetMb: 100 * GB, pinnableMb: 40 * GB };
  const models = [
    model('qwen', 21.5, { isDefault: true }),
    model('qwen-unc', 17.5),
    model('video', 44, { isLlm: false, pinSupported: false, kind: 'video' }),
    model('image', 15.5, { isLlm: false, pinSupported: false, kind: 'image', lastUsedAt: 10 }),
    model('sound', 11, { isLlm: false, pinSupported: false, kind: 'sound', lastUsedAt: 5 }),
    model('empty', 0, { isLlm: false, pinSupported: false }),
  ];
  const plan = planFit(models, [], budget, { totalMb: 256 * GB, floorMb: 26 * GB, headroomMb: 62 * GB });
  const proposed = Object.fromEntries(plan.entries.map((e) => [e.id, e.proposed]));
  it('pins LLMs in priority order while the pin budget lasts, then keeps warm what fits, then off', () => {
    expect(plan.entries.map((e) => e.id)).toEqual(['qwen', 'qwen-unc', 'image', 'sound', 'empty', 'video']);
    expect(proposed).toEqual({ qwen: 'pin', 'qwen-unc': 'pin', image: 'warm', sound: 'warm', empty: 'off', video: 'off' });
    expect(plan.totals.pinned_mb).toBe(Math.ceil(21.5 * GB) + Math.ceil(17.5 * GB));
    expect(plan.totals.warm_mb).toBe(Math.ceil(15.5 * GB) + 11 * GB);
    expect(plan.totals.pinned_mb + plan.totals.warm_mb).toBeLessThanOrEqual(budget.warmBudgetMb);
    expect(plan.entries.find((e) => e.id === 'video')?.reason).toMatch(/does not fit/);
  });
  it('keeps an LLM warm when the pin budget is used up', () => {
    const small = planFit(models, [], { ...budget, pinBudgetMb: 25 * GB }, { totalMb: 1, floorMb: 1, headroomMb: 1 });
    expect(small.entries.find((e) => e.id === 'qwen-unc')?.proposed).toBe('warm');
  });
  it('lets the owner order win', () => {
    const ordered = planFit(models, ['video'], budget, { totalMb: 1, floorMb: 1, headroomMb: 1 });
    expect(ordered.entries[0]?.id).toBe('video');
    expect(ordered.entries[0]?.proposed).toBe('warm');
  });
});

describe('release order when RAM is tight', () => {
  const pins = [
    { id: 'a', rank: 1, sizeMb: 20 * GB, loading: false, running: false },
    { id: 'b', rank: 2, sizeMb: 18 * GB, loading: false, running: false },
    { id: 'c', rank: 3, sizeMb: 5 * GB, loading: false, running: false },
    { id: 'd', rank: 4, sizeMb: 5 * GB, loading: true, running: false },
    { id: 'e', rank: 5, sizeMb: 5 * GB, loading: false, running: true },
  ];
  it('releases lowest priority first, only as many as needed, never a loading model, not a running one', () => {
    expect(releaseOrder(pins, 4 * GB)).toEqual(['c']);
    expect(releaseOrder(pins, 20 * GB)).toEqual(['c', 'b']);
    expect(releaseOrder(pins, 1000 * GB)).toEqual(['c', 'b', 'a']);
    expect(releaseOrder(pins, 0)).toEqual([]);
  });
  it('never releases the copy of the model that is waiting to start', () => {
    expect(releaseOrder(pins, 4 * GB, new Set(['c']))).toEqual(['b']);
  });
});

describe('the shared host-RAM budget (pool/ram.ts)', () => {
  const models = { llm: { hostRamMb: 2000, hostRamGrowMb: 16384 }, video: { hostRamMb: 62000 } };
  it('counts prompt caches of live replicas and the whole need of loading ones', () => {
    expect(modelRamNeedMb(models.llm)).toBe(18384);
    expect(committedRamMb([{ model: 'llm', state: 'ready' }, { model: 'video', state: 'loading' }, { model: 'video', state: 'failed' }], models)).toBe(16384 + 62000);
    expect(admissibleRamMb(null, [], models)).toBeNull();
  });
  it('admits and computes the shortfall with the reserve', () => {
    expect(ramAdmits(70000, models.video, 4096)).toBe(true);
    expect(ramAdmits(65000, models.video, 4096)).toBe(false);
    expect(ramShortfallMb(65000, models.video, 4096)).toBe(1096);
    expect(ramShortfallMb(null, models.video, 4096)).toBe(0);
  });
});

describe('load time estimate', () => {
  it('is size over speed plus start-up', () => {
    expect(estimateLoadS(19e9, 135)).toBe(144);
    expect(estimateLoadS(19e9, 1300)).toBe(18);
    expect(estimateLoadS(0, 100)).toBeNull();
  });
});
