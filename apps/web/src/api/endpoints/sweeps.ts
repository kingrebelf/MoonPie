/**
 * Compare grids (`/v1/sweeps*`, docs/API.md "Compare grids"): one request, one job per cell through the normal queue.
 * Shapes are those of `apps/server/src/generators/sweep.ts`. Every path starts with `/v1/`, so the focused studio
 * entry's transport prefix moves them under `/api/studio` like the rest of the job surface.
 */
import type { SweepCreated, SweepKind, SweepRequest, SweepSummary, SweepTidyResult, SweepView } from '@moonpie/shared';
import { del, get, post } from './core';
import type { CallOptions } from './core';

const base = '/v1/sweeps';
const one = (id: string): string => `${base}/${encodeURIComponent(id)}`;

export const sweeps = {
  /** Queue a grid (202). The answer lists the cell jobs, so they can be tracked like any job. */
  create: (body: SweepRequest, o?: CallOptions) => post<SweepCreated>(base, body, o),
  /** The caller's grids, newest first. */
  list: (q?: { kind?: SweepKind; limit?: number }, o?: CallOptions) => get<{ sweeps: SweepSummary[] }>(base, o, { ...q }),
  get: (id: string, o?: CallOptions) => get<SweepView>(one(id), o),
  /** Keep these cells and delete every other cell of the grid (cancelling those still waiting). */
  keep: (id: string, keep: string[], o?: CallOptions) => post<SweepTidyResult>(`${one(id)}/keep`, { keep }, o),
  /** Delete the whole grid. */
  remove: (id: string, o?: CallOptions) => del<SweepTidyResult>(one(id), o),
};
