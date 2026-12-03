/**
 * Oven Window (`/oven`): what each oven shows, from the view the server composes (`GET /api/oven/events`).
 * Pure: the page and the tests share it.
 */
import { ovenModelLine } from '@moonpie/shared';
import type { OvenGpu, OvenJob, OvenJobKind, OvenModel, OvenView } from '@moonpie/shared';

/** What is drawn behind the glass. */
export type SceneKind = OvenJobKind | 'empty' | 'warming';

export const KIND_NOUN: Record<OvenJobKind, string> = {
  image: 'a picture', cutout: 'a cut-out', '3d': 'a 3D model', sound: 'a sound', music: 'a song', video: 'a video', avatar: 'the avatar', voice: 'a voice line', train: 'a training run', chat: 'a chat',
};

export interface OvenFace {
  /** `baking`: work in progress; `warming`: a model is loading; `ready`: a model is resident and idle; `empty`. */
  state: 'baking' | 'warming' | 'ready' | 'empty';
  scene: SceneKind;
  /** "TRELLIS.2 · "Tin robot"" or "Qwen 27B · 2 chats". */
  title: string;
  /** The small line under the title. */
  line: string;
  /** 0 to 1 while a job reports progress; null draws no ring. */
  progress: number | null;
  /** Other jobs in the same oven. */
  more: number;
  mine: boolean;
}

function jobTitle(job: OvenJob): string {
  if (job.mine && job.title) return `${job.model_title} · “${job.title}”`;
  return `${job.model_title} · ${KIND_NOUN[job.kind] ?? 'a job'}`;
}

function jobLine(job: OvenJob): string {
  if (job.state === 'loading') return 'warming up the model';
  if (job.mine && job.message) return job.message;
  return job.mine ? 'baking' : 'baking for someone else';
}

const busiest = (models: readonly OvenModel[]): OvenModel | null => [...models].sort((a, b) => b.busy - a.busy)[0] ?? null;

/** What one oven shows: its first job (the viewer's own first), else its busiest model, else an empty oven. */
export function ovenFace(gpu: Pick<OvenGpu, 'jobs' | 'models'>): OvenFace {
  const jobs = [...gpu.jobs].sort((a, b) => Number(b.mine) - Number(a.mine) || Number(b.state === 'running') - Number(a.state === 'running'));
  const job = jobs[0];
  if (job) {
    return {
      state: job.state === 'loading' ? 'warming' : 'baking',
      scene: job.state === 'loading' ? 'warming' : job.kind,
      title: jobTitle(job),
      line: jobLine(job),
      progress: job.state === 'running' ? job.progress : null,
      more: jobs.length - 1,
      mine: job.mine,
    };
  }
  const model = busiest(gpu.models);
  if (!model) return { state: 'empty', scene: 'empty', title: 'Empty', line: 'nothing loaded', progress: null, more: 0, mine: false };
  const others = gpu.models.length - 1;
  const title = others > 0 ? `${model.title} +${others}` : model.title;
  const line = ovenModelLine(model);
  if (model.state === 'loading' || model.state === 'starting') return { state: 'warming', scene: 'warming', title, line, progress: null, more: 0, mine: false };
  if (model.busy > 0) return { state: 'baking', scene: model.kind === 'llm' ? 'chat' : model.kind, title: `${title} · ${line}`, line: 'working', progress: null, more: 0, mine: false };
  return { state: 'ready', scene: model.kind === 'llm' ? 'chat' : model.kind, title, line, progress: null, more: 0, mine: false };
}

/** The colour of an oven's glow: cool violet when cold, through gold, to a hot orange. */
export function glowColor(heat: number): string {
  const h = Math.max(0, Math.min(1, heat));
  // Hue 265 (violet) -> 40 (gold) -> 18 (ember), by way of the reds; lightness and chroma rise with the heat.
  const hue = h < 0.5 ? 265 + (h / 0.5) * 135 : 40 - ((h - 0.5) / 0.5) * 22;
  return `hsl(${Math.round(hue % 360)} ${Math.round(55 + h * 40)}% ${Math.round(58 + h * 6)}%)`;
}

/** "21:40" in the screen's own time zone. */
export function clockText(date: Date): string {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/** Ids of the viewer's own jobs in a view. */
export function ownJobIds(view: OvenView | null): string[] {
  if (!view) return [];
  return [...view.gpus.flatMap((gpu) => gpu.jobs), ...view.trays].flatMap((job) => (job.mine && job.id ? [job.id] : [])).sort();
}

/** Own jobs that were in `before` and are gone from `after`: finished (or cancelled), so the shelf is worth reading again. */
export function finishedSince(before: readonly string[], after: readonly string[]): string[] {
  const now = new Set(after);
  return before.filter((id) => !now.has(id));
}

/** Nothing is baking and nothing waits: the screen may drift through favourites. */
export function isIdle(view: OvenView | null): boolean {
  return !!view && view.baking === 0 && view.waiting === 0;
}

/** How long to wait before connecting again after the feed dropped (seconds): 1, 2, 4 ... 30. */
export function retryDelay(attempt: number): number {
  return Math.min(30, 2 ** Math.max(0, Math.min(10, attempt)));
}
