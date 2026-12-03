import { useEffect, useRef, useState } from 'react';
import type { TrainingMetricPoint, TrainingRun } from '@moonpie/shared';
import { isActiveRun, mergePoints, type TrainingHost } from './model';

const POLL_MS = 3000;

/**
 * Metric points of some runs: everything once, then live (the host's stream when it has one, else polling
 * `metrics(id, after)` while the run is active). Keyed by run id.
 */
export function useRunPoints(host: TrainingHost | null, runs: readonly Pick<TrainingRun, 'id' | 'state'>[], initial?: Record<string, TrainingMetricPoint[]>): Record<string, TrainingMetricPoint[]> {
  const [points, setPoints] = useState<Record<string, TrainingMetricPoint[]>>(initial ?? {});
  const ref = useRef(points);
  ref.current = points;
  const key = runs.map((r) => `${r.id}:${isActiveRun(r) ? 1 : 0}`).join(',');

  useEffect(() => {
    if (!host) return;
    let live = true;
    const offs: (() => void)[] = [];
    const timers: ReturnType<typeof setTimeout>[] = [];
    const add = (id: string, more: TrainingMetricPoint[]) => {
      if (!live || !more.length) return;
      setPoints((p) => ({ ...p, [id]: mergePoints(p[id] ?? [], more) }));
    };
    for (const r of runs) {
      const active = isActiveRun(r);
      const have = ref.current[r.id];
      const lastStep = (): number | undefined => { const l = ref.current[r.id]; return l?.length ? l[l.length - 1]!.step : undefined; };
      const first = have?.length ? host.runs.metrics(r.id, lastStep()) : host.runs.metrics(r.id);
      void first.then((pts) => add(r.id, pts), () => undefined).then(() => {
        if (!live || !active) return;
        if (host.runs.subscribeMetrics) {
          offs.push(host.runs.subscribeMetrics(r.id, (p) => add(r.id, [p])));
          return;
        }
        const tick = () => {
          host.runs.metrics(r.id, lastStep()).then((pts) => add(r.id, pts), () => undefined).finally(() => { if (live) timers.push(setTimeout(tick, POLL_MS)); });
        };
        timers.push(setTimeout(tick, POLL_MS));
      });
    }
    return () => {
      live = false;
      for (const off of offs) off();
      for (const t of timers) clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host, key]);

  return points;
}

/** Re-render every `ms` (for "x minutes ago" and ETAs). */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}
