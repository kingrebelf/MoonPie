/**
 * What the repository page downloaded together (the model's parts, its projector, its draft), kept in this browser
 * so the Downloads tab can offer "Add as a model" with the right companions once the files are there. The server
 * does not need it: a download registers just as well without it, the projector and draft are found by name.
 */
import { roleOf } from '@moonpie/shared';
import type { ModelDownload } from '../../api';

export interface DownloadPlan {
  repo: string;
  variant: string;
  label: string;
  /** Download ids of the model's file(s), first part first. */
  model: string[];
  mmproj: string | null;
  draft: string | null;
  template_repo?: string;
  created_at: number;
}

const KEY = 'moonpie.model-plans.v1';

export function readPlans(): DownloadPlan[] {
  try {
    const raw = globalThis.localStorage?.getItem(KEY);
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(list) ? list.filter((p): p is DownloadPlan => !!p && Array.isArray((p as DownloadPlan).model)) : [];
  } catch {
    return [];
  }
}

export function savePlan(plan: DownloadPlan): void {
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify([plan, ...readPlans().filter((p) => p.model[0] !== plan.model[0])].slice(0, 30)));
  } catch {
    // no storage: the Downloads tab still offers to add each finished file
  }
}

export function dropPlan(firstDownload: string): void {
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify(readPlans().filter((p) => p.model[0] !== firstDownload)));
  } catch {
    // nothing to drop
  }
}

/** Roles of companion files, by their names: the server's `roleOf` (mtp, nextn, dflash, dspark, eagle, draft). */
export function roleOfFile(name: string): 'model' | 'mmproj' | 'draft' | 'imatrix' {
  return roleOf(name);
}

export interface ReadyItem {
  /** The first (or only) part's download. */
  download: ModelDownload;
  plan: DownloadPlan | null;
  /** Paths of the companions, when their downloads are done. */
  mmproj: string | null | undefined;
  draft: string | null | undefined;
  /** Every part and companion is done. */
  complete: boolean;
}

/**
 * Finished model downloads that are not registered yet, with their plan. A split model is ready when all its parts
 * are; later parts never show on their own.
 */
export function readyToAdd(downloads: readonly ModelDownload[], plans: readonly DownloadPlan[], registeredPaths: ReadonlySet<string>): ReadyItem[] {
  const byId = new Map(downloads.map((d) => [d.id, d]));
  const out: ReadyItem[] = [];
  const claimed = new Set<string>();
  for (const plan of plans) {
    const first = byId.get(plan.model[0] ?? '');
    if (!first) continue;
    for (const id of [...plan.model, plan.mmproj, plan.draft]) if (id) claimed.add(id);
    if (first.registered || registeredPaths.has(first.path)) continue;
    const parts = plan.model.map((id) => byId.get(id));
    const extra = (id: string | null): string | null | undefined => {
      if (!id) return null;
      const d = byId.get(id);
      return d?.state === 'done' ? d.path : undefined;
    };
    const mmproj = extra(plan.mmproj);
    const draft = extra(plan.draft);
    const complete = parts.every((d) => d?.state === 'done') && mmproj !== undefined && draft !== undefined;
    if (parts.some((d) => d?.state === 'done') || complete) out.push({ download: first, plan, mmproj, draft, complete });
  }
  for (const d of downloads) {
    if (claimed.has(d.id) || d.state !== 'done' || d.registered || registeredPaths.has(d.path)) continue;
    if (roleOfFile(d.filename) !== 'model') continue;
    const part = /-(\d{5})-of-\d{5}\.gguf$/i.exec(d.filename);
    if (part && part[1] !== '00001') continue;
    out.push({ download: d, plan: null, mmproj: undefined, draft: undefined, complete: true });
  }
  return out;
}
