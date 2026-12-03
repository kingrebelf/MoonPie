/**
 * Oven Window (docs/OVEN-WINDOW.md): `/oven`, a full-screen, read-only view of what the box is baking, for a spare
 * screen. One oven per GPU: the models inside, the jobs in progress, how warm the card is. The server composes the
 * view (`GET /api/oven`, live on `GET /api/oven/events`) so a wall screen never receives more than it may show:
 * the viewer's own jobs carry their titles; other people's are a kind and a progress, no words; incognito and
 * hidden jobs are not in it at all.
 */

export const OVEN_ROUTES = {
  view: '/api/oven',
  events: '/api/oven/events',
} as const;

export type OvenJobKind = 'image' | 'cutout' | '3d' | 'sound' | 'music' | 'video' | 'avatar' | 'voice' | 'train' | 'chat';

/** One thing baking or waiting. */
export interface OvenJob {
  /** A key for lists. The job id for the viewer's own jobs; an opaque counter otherwise. */
  key: string;
  /** The viewer's own job: `id`, `title` and `message` are set. */
  mine: boolean;
  id: string | null;
  kind: OvenJobKind;
  /** The job's name or the start of its prompt (own jobs only). */
  title: string | null;
  model: string;
  model_title: string;
  state: 'queued' | 'loading' | 'running';
  /** 0 to 1. */
  progress: number;
  /** What the worker says it is doing (own jobs only). */
  message: string | null;
  gpu: number | null;
  /** Place in its model's queue while it waits (1 = next), else null. */
  position: number | null;
  started_at: number | null;
}

/** A model resident on a GPU. */
export interface OvenModel {
  id: string;
  title: string;
  kind: 'llm' | OvenJobKind;
  state: 'loading' | 'ready' | 'draining' | 'unloading' | 'failed' | 'starting' | 'stopping';
  /** Work in progress on it (jobs, or chats for a language model). */
  busy: number;
  capacity: number;
}

export interface OvenGpu {
  index: number;
  name: string;
  temp_c: number | null;
  util_pct: number | null;
  power_w: number | null;
  vram_used_mb: number | null;
  vram_total_mb: number | null;
  /** 0 (cold) to 1 (hot): how warm the oven glows. */
  heat: number;
  models: OvenModel[];
  /** Jobs running or loading on this GPU. */
  jobs: OvenJob[];
}

export interface OvenView {
  time: number;
  /** Watts at the wall (or the best total there is); null without a reading. */
  power_w: number | null;
  /** The owner setting `generators.oven.pictures`: false = names only, the page shows no pictures. */
  pictures: boolean;
  gpus: OvenGpu[];
  /** Jobs waiting for an oven, oldest first. */
  trays: OvenJob[];
  baking: number;
  waiting: number;
}

/** How warm an oven glows: 35 °C and below is cold, 85 °C and above is as hot as it gets; without a reading, its load. */
export function ovenHeat(tempC: number | null | undefined, utilPct: number | null | undefined): number {
  if (typeof tempC === 'number' && Number.isFinite(tempC)) return Math.round(Math.max(0, Math.min(1, (tempC - 35) / 50)) * 100) / 100;
  if (typeof utilPct === 'number' && Number.isFinite(utilPct)) return Math.round(Math.max(0, Math.min(1, utilPct / 100)) * 60) / 100;
  return 0;
}

/** "3 baking, 2 on trays". */
export function ovenSummary(view: Pick<OvenView, 'baking' | 'waiting'>): string {
  if (view.baking === 0 && view.waiting === 0) return 'nothing baking';
  const parts: string[] = [];
  if (view.baking > 0) parts.push(`${view.baking} baking`);
  if (view.waiting > 0) parts.push(`${view.waiting} on ${view.waiting === 1 ? 'a tray' : 'trays'}`);
  return parts.join(', ');
}

/** The line under a model: "2 chats", "1 job", "ready". */
export function ovenModelLine(model: Pick<OvenModel, 'kind' | 'state' | 'busy'>): string {
  if (model.state === 'loading' || model.state === 'starting') return 'warming up';
  if (model.state === 'draining' || model.state === 'unloading' || model.state === 'stopping') return 'making room';
  if (model.state === 'failed') return 'did not start';
  if (model.busy <= 0) return 'ready';
  const noun = model.kind === 'llm' ? 'chat' : 'job';
  return `${model.busy} ${noun}${model.busy === 1 ? '' : 's'}`;
}
