import type { JobView } from './generators.js';

/**
 * Compare grids (`/v1/sweeps`, docs/API.md "Compare grids"): one request, one to two axes of values (seeds, prompt
 * variants, steps, guidance), one job per cell through the normal queue. Every cell is an ordinary job of its kind
 * that also carries `sweep` (its grid and place); the grid is read back, kept or tidied as a whole.
 */

export const SWEEP_KINDS = ['image', 'sound', 'video'] as const;
export type SweepKind = (typeof SWEEP_KINDS)[number];

export const SWEEP_PARAMS = ['seed', 'prompt', 'steps', 'guidance'] as const;
export type SweepParam = (typeof SWEEP_PARAMS)[number];

/** Most cells one grid may have. */
export const SWEEP_MAX_CELLS = 16;
/** Most values on one axis. */
export const SWEEP_MAX_VALUES = 16;
/** Axes per grid: columns, then rows. */
export const SWEEP_MAX_AXES = 2;
/**
 * Most compare cells one caller may have waiting or running at once, over all their grids. Keeps one person's grids
 * from filling the queue in a burst; single jobs are not counted.
 */
export const SWEEP_MAX_PENDING_CELLS = 16;

export interface SweepField {
  /** The request field the value goes into. */
  field: string;
  label: string;
  type: 'int' | 'number' | 'text';
  min: number;
  max: number;
}

/** What each kind can compare, the request field each axis sets and its limits (the create route's own limits). */
export const SWEEP_FIELDS: Record<SweepKind, Partial<Record<SweepParam, SweepField>>> = {
  image: {
    seed: { field: 'seed', label: 'Seed', type: 'int', min: 0, max: Number.MAX_SAFE_INTEGER },
    prompt: { field: 'prompt', label: 'Prompt', type: 'text', min: 1, max: 8000 },
    steps: { field: 'steps', label: 'Steps', type: 'int', min: 1, max: 12 },
  },
  sound: {
    seed: { field: 'seed', label: 'Seed', type: 'int', min: 0, max: 2 ** 31 - 1 },
    prompt: { field: 'prompt', label: 'Prompt', type: 'text', min: 2, max: 600 },
    steps: { field: 'steps', label: 'Steps', type: 'int', min: 1, max: 150 },
    guidance: { field: 'cfg_scale', label: 'Guidance', type: 'number', min: 1, max: 12 },
  },
  video: {
    seed: { field: 'seed', label: 'Seed', type: 'int', min: 0, max: 2 ** 31 - 1 },
    prompt: { field: 'prompt', label: 'Prompt', type: 'text', min: 2, max: 2000 },
    steps: { field: 'steps', label: 'Steps', type: 'int', min: 2, max: 30 },
    guidance: { field: 'guidance', label: 'Guidance', type: 'number', min: 1, max: 8 },
  },
};

export type SweepValue = number | string;

export interface SweepAxis {
  param: SweepParam;
  values: SweepValue[];
}

/** `POST /v1/sweeps`. */
export interface SweepRequest {
  kind: SweepKind;
  /** The create request of that kind (`POST /v1/images/generations`, `/v1/sounds`, `/v1/videos`); `variations` is ignored. */
  request: Record<string, unknown>;
  /** One or two axes: the first is the columns, the second the rows. */
  axes: SweepAxis[];
}

/** Where a cell sits: stored on its job as `sweep`. */
export interface SweepPlace {
  id: string;
  index: number;
  /** Column (value index on the first axis). */
  x: number;
  /** Row (value index on the second axis; 0 with one axis). */
  y: number;
  axes: SweepAxis[];
}

export interface SweepCellPlan {
  index: number;
  x: number;
  y: number;
  /** Request fields this cell sets. */
  overrides: Record<string, SweepValue>;
  /** "seed 7 · steps 4". */
  label: string;
}

export interface SweepCell {
  index: number;
  x: number;
  y: number;
  label: string;
  job: JobView & Record<string, unknown>;
}

/** `GET /v1/sweeps/{id}`. */
export interface SweepView {
  id: string;
  kind: SweepKind;
  axes: SweepAxis[];
  created_at: number;
  /** Cells still on the server, in grid order (deleted cells are left out). */
  cells: SweepCell[];
  /** Cells the grid was made with. */
  planned: number;
  /** Cells that are finished (succeeded, failed or cancelled). */
  finished: number;
}

/** `POST /v1/sweeps` answers 202 with the grid and the created jobs (so a client can track them like any job). */
export interface SweepCreated extends SweepView {
  ids: string[];
  jobs: (JobView & Record<string, unknown>)[];
}

/** One row of `GET /v1/sweeps`. */
export interface SweepSummary {
  id: string;
  kind: SweepKind;
  axes: SweepAxis[];
  created_at: number;
  cells: number;
  finished: number;
  /** A succeeded cell to show as the grid's picture, or null. */
  cover: string | null;
  prompt: string | null;
}

/** `POST /v1/sweeps/{id}/keep`: keep these cells, delete (or cancel, then delete) every other cell of the grid. */
export interface SweepKeepRequest {
  keep: string[];
}

export interface SweepTidyResult {
  kept: string[];
  deleted: string[];
  /** Cells that were still waiting or running: cancelled, then deleted. */
  cancelled: string[];
}

/** A value as a short label: prompts cut to 40 characters, numbers as they are. */
export function sweepValueLabel(param: SweepParam, value: SweepValue): string {
  if (param === 'prompt') {
    const text = String(value).trim().replace(/\s+/g, ' ');
    return text.length > 40 ? `${text.slice(0, 39)}…` : text;
  }
  return `${param === 'guidance' ? 'guidance' : param} ${value}`;
}

/** Why one axis cannot be used for this kind, or null. Values are checked against the kind's own limits. */
export function sweepAxisProblem(kind: SweepKind, axis: unknown): string | null {
  if (!axis || typeof axis !== 'object') return 'each axis must be an object with param and values';
  const { param, values } = axis as { param?: unknown; values?: unknown };
  if (typeof param !== 'string' || !(SWEEP_PARAMS as readonly string[]).includes(param)) return `param must be one of ${SWEEP_PARAMS.join(', ')}`;
  const field = SWEEP_FIELDS[kind][param as SweepParam];
  if (!field) return `${kind} grids cannot compare ${param}`;
  if (!Array.isArray(values) || values.length < 1 || values.length > SWEEP_MAX_VALUES) return `${param} needs 1 to ${SWEEP_MAX_VALUES} values`;
  for (const value of values) {
    if (field.type === 'text') {
      if (typeof value !== 'string' || value.trim().length < field.min) return `each ${param} needs at least ${field.min} character${field.min === 1 ? '' : 's'}`;
      if (value.length > field.max) return `each ${param} must be at most ${field.max} characters`;
    } else {
      if (typeof value !== 'number' || !Number.isFinite(value) || (field.type === 'int' && !Number.isInteger(value))) return `${param} values must be ${field.type === 'int' ? 'whole numbers' : 'numbers'}`;
      if (value < field.min || value > field.max) return `${param} values must be from ${field.min} to ${field.max}`;
    }
  }
  if (new Set(values.map((value) => (typeof value === 'string' ? value.trim() : value))).size !== values.length) return `${param} values must be different from each other`;
  return null;
}

/**
 * The cells of a grid, columns (first axis) fastest, or the reason it cannot be made. Two axes must compare different
 * things; the product of their lengths is at most `SWEEP_MAX_CELLS`.
 */
export function planSweep(kind: SweepKind, axes: unknown): { cells: SweepCellPlan[]; axes: SweepAxis[] } | { error: string } {
  if (!(SWEEP_KINDS as readonly string[]).includes(kind)) return { error: `kind must be one of ${SWEEP_KINDS.join(', ')}` };
  if (!Array.isArray(axes) || axes.length < 1 || axes.length > SWEEP_MAX_AXES) return { error: `axes must be a list of 1 to ${SWEEP_MAX_AXES} axes` };
  for (const axis of axes) {
    const problem = sweepAxisProblem(kind, axis);
    if (problem) return { error: problem };
  }
  const clean = (axes as SweepAxis[]).map((axis) => ({ param: axis.param, values: axis.values.map((value) => (typeof value === 'string' ? value.trim() : value)) }));
  const [cols, rows] = clean as [SweepAxis, SweepAxis | undefined];
  if (rows && rows.param === cols.param) return { error: 'the two axes must compare different things' };
  const total = cols.values.length * (rows?.values.length ?? 1);
  if (total > SWEEP_MAX_CELLS) return { error: `a grid has at most ${SWEEP_MAX_CELLS} cells (this one would have ${total})` };
  const fields = SWEEP_FIELDS[kind];
  const cells: SweepCellPlan[] = [];
  for (let y = 0; y < (rows?.values.length ?? 1); y += 1) {
    for (let x = 0; x < cols.values.length; x += 1) {
      const overrides: Record<string, SweepValue> = {};
      const labels: string[] = [];
      for (const [axis, at] of [[cols, x], ...(rows ? [[rows, y]] : [])] as [SweepAxis, number][]) {
        const value = axis.values[at] as SweepValue;
        overrides[(fields[axis.param] as SweepField).field] = value;
        labels.push(sweepValueLabel(axis.param, value));
      }
      cells.push({ index: cells.length, x, y, overrides, label: labels.join(' · ') });
    }
  }
  return { cells, axes: clean };
}

/** Parse "1, 2, 5-8" style text into numbers (ranges inclusive, at most `SWEEP_MAX_VALUES` values). Used by the forms. */
export function parseSweepNumbers(text: string, integer = true): { values: number[] } | { error: string } {
  const values: number[] = [];
  for (const raw of text.split(/[,\s]+/).filter(Boolean)) {
    const range = integer ? /^(\d+)-(\d+)$/.exec(raw) : null;
    if (range) {
      const from = Number(range[1]);
      const to = Number(range[2]);
      if (to < from) return { error: `${raw}: the range goes backwards` };
      if (to - from + 1 + values.length > SWEEP_MAX_VALUES) return { error: `at most ${SWEEP_MAX_VALUES} values` };
      for (let value = from; value <= to; value += 1) values.push(value);
      continue;
    }
    const value = Number(raw);
    if (!Number.isFinite(value) || (integer && !Number.isInteger(value))) return { error: `${raw} is not a ${integer ? 'whole number' : 'number'}` };
    values.push(value);
  }
  if (values.length > SWEEP_MAX_VALUES) return { error: `at most ${SWEEP_MAX_VALUES} values` };
  return { values };
}

/** One axis as a form holds it: numbers as "1, 2, 5-8", prompts one per line. */
export interface SweepAxisDraft {
  param: SweepParam;
  text: string;
}

/** Compare mode of a studio form: on or off, columns then (optionally) rows. */
export interface SweepCompareDraft {
  on: boolean;
  axes: SweepAxisDraft[];
}

/** The axes of a form's draft ready for `POST /v1/sweeps` with the grid size, or why not, in plain words. */
export function sweepDraftAxes(kind: SweepKind, draft: SweepCompareDraft): { axes: SweepAxis[]; cols: number; rows: number } | { error: string } {
  const axes: SweepAxis[] = [];
  for (const [i, axis] of draft.axes.entries()) {
    const field = SWEEP_FIELDS[kind][axis.param];
    const where = i === 0 ? 'columns' : 'rows';
    if (!field) return { error: `This studio cannot compare ${axis.param}.` };
    if (field.type === 'text') {
      const values = axis.text.split('\n').map((line) => line.trim()).filter(Boolean);
      if (values.length === 0) return { error: `Add a prompt per line for the ${where}.` };
      axes.push({ param: axis.param, values });
      continue;
    }
    const parsed = parseSweepNumbers(axis.text, field.type === 'int');
    if ('error' in parsed) return { error: `${field.label} (${where}): ${parsed.error}.` };
    if (parsed.values.length === 0) return { error: `Add ${field.label.toLowerCase()} values for the ${where}.` };
    axes.push({ param: axis.param, values: parsed.values });
  }
  const plan = planSweep(kind, axes);
  if ('error' in plan) return { error: `${plan.error.charAt(0).toUpperCase()}${plan.error.slice(1)}.` };
  return { axes: plan.axes, cols: plan.axes[0]?.values.length ?? 0, rows: plan.axes[1]?.values.length ?? 1 };
}
