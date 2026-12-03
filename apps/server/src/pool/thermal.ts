/**
 * Thermal hints for GPU placement (`thermal.pool`, docs/OPERATIONS.md "Thermals, fans and quiet hours"). Pure.
 *
 * The thermal module (src/thermal/) hands the scheduler each GPU's temperature and whether the governor is holding it
 * below its power ceiling. Placement uses them only to break ties between candidates that cost the same (same level of
 * eviction, same tier): it never evicts, drains or moves work because of temperature.
 */
import type { GpuState, GpuThermal } from './types.js';

/** Default margin (°C) by which another GPU must be cooler before it beats the model's own order. */
export const DEFAULT_COOLER_MARGIN_C = 8;

export type ThermalLookup = (index: number) => GpuThermal | undefined;

function summary(gpus: readonly number[], lookup: ThermalLookup): { capped: number; maxTemp: number | null } {
  let capped = 0;
  let maxTemp: number | null = null;
  for (const index of gpus) {
    const t = lookup(index);
    if (!t) continue;
    if (t.capped) capped += 1;
    if (t.tempC !== null) maxTemp = maxTemp === null ? t.tempC : Math.max(maxTemp, t.tempC);
  }
  return { capped, maxTemp };
}

/**
 * Whether candidate `a` is thermally better than `b` (which comes earlier in the model's order): fewer cards held back by
 * the governor, or, with as many, a hottest card at least `marginC` cooler. Unknown temperatures never win.
 */
export function thermallyBetter(a: readonly number[], b: readonly number[], lookup: ThermalLookup, marginC = DEFAULT_COOLER_MARGIN_C): boolean {
  const sa = summary(a, lookup);
  const sb = summary(b, lookup);
  if (sa.capped !== sb.capped) return sa.capped < sb.capped;
  if (sa.maxTemp === null || sb.maxTemp === null) return false;
  return sb.maxTemp - sa.maxTemp >= marginC;
}

/** A lookup over the GPU states of one decision. */
export function lookupFrom(gpus: ReadonlyMap<number, GpuState>): ThermalLookup {
  return (index) => gpus.get(index)?.thermal;
}

/** Order for handing out a slot among equally loaded replicas: not held back first, then cooler. */
export function slotHeat(gpus: readonly number[], lookup: ThermalLookup): number {
  const s = summary(gpus, lookup);
  return s.capped * 1000 + (s.maxTemp ?? 0);
}
