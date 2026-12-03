import { useMemo, useState } from 'react';
import { Blend, FlaskConical, ListFilter, Puzzle, Rocket } from 'lucide-react';
import { METHOD_INFO, TRAINING_METHODS, type TrainingMethod, type TrainingMetricPoint, type TrainingRun } from '@moonpie/shared';
import { Button, EmptyState, Meter, Segmented, Select } from '../components/core';
import { Sparkline } from '../charts/Sparkline';
import { formatRelativeTime } from '../lib/format';
import { SectionHeader } from '../visual/SectionHeader';
import { JobStateTag } from '../visual/kinds';
import { ORIGIN_LABEL, formatEta, isActiveRun, mixableRuns, runOrigin, runProgress } from './model';
import { MethodIcon, MethodTag } from './parts';

export type RunStateFilter = 'all' | 'active' | 'succeeded' | 'stopped';

export function filterRuns(runs: readonly TrainingRun[], state: RunStateFilter, method: TrainingMethod | 'all'): TrainingRun[] {
  return runs.filter((r) => {
    if (method !== 'all' && r.method !== method) return false;
    if (state === 'active') return isActiveRun(r);
    if (state === 'succeeded') return r.state === 'succeeded';
    if (state === 'stopped') return r.state === 'failed' || r.state === 'cancelled';
    return true;
  });
}

export interface RunsListProps {
  runs: TrainingRun[];
  points: Record<string, TrainingMetricPoint[]>;
  onOpen(id: string): void;
  onNew(): void;
  /** Bring in an outside LoRA adapter (shown when the host can). */
  onImport?: () => void;
  /** Combine adapters (shown when the host can and two are finished). */
  onMix?: () => void;
  initialFilter?: { state?: RunStateFilter; method?: TrainingMethod | 'all' };
}

/** Every run, newest first, with filters by state and method and a loss sparkline each. */
export function RunsList({ runs, points, onOpen, onNew, onImport, onMix, initialFilter }: RunsListProps) {
  const [state, setState] = useState<RunStateFilter>(initialFilter?.state ?? 'all');
  const [method, setMethod] = useState<TrainingMethod | 'all'>(initialFilter?.method ?? 'all');
  const shown = useMemo(() => filterRuns(runs, state, method).sort((a, b) => b.created_at - a.created_at), [runs, state, method]);
  const count = (f: RunStateFilter) => filterRuns(runs, f, method).length;
  return (
    <div className="tr-runs">
      <SectionHeader
        icon={FlaskConical}
        tone="violet"
        size="sm"
        as="h3"
        title="Runs"
        subtitle={`${runs.length} in all`}
        actions={
          <>
            {onImport && <Button variant="ghost" size="sm" icon={<Puzzle size={14} />} onClick={onImport} data-testid="tr-import-adapter">Import adapter</Button>}
            {onMix && <Button variant="ghost" size="sm" icon={<Blend size={14} />} onClick={onMix} disabled={mixableRuns(runs).length < 2} title={mixableRuns(runs).length < 2 ? 'Needs two finished adapters of one base' : undefined} data-testid="tr-mix-adapters">Mix adapters</Button>}
            <Button variant="gold" size="sm" icon={<Rocket size={14} />} onClick={onNew}>New run</Button>
          </>
        }
      />
      <div className="tr-filters">
        <Segmented<RunStateFilter>
          aria-label="State"
          size="sm"
          value={state}
          onChange={setState}
          options={[
            { value: 'all', label: `All ${count('all')}` },
            { value: 'active', label: `Running ${count('active')}` },
            { value: 'succeeded', label: `Done ${count('succeeded')}` },
            { value: 'stopped', label: `Stopped ${count('stopped')}` },
          ]}
        />
        <span className="tr-filters__method">
          <ListFilter size={14} aria-hidden />
          <Select size="sm" value={method} onChange={(v) => setMethod(v as TrainingMethod | 'all')} options={[{ value: 'all', label: 'Every method' }, ...TRAINING_METHODS.map((m) => ({ value: m, label: METHOD_INFO[m].label }))]} aria-label="Method" />
        </span>
      </div>
      {shown.length === 0 ? (
        <EmptyState compact icon={FlaskConical} tone="violet" title={runs.length ? 'No run matches' : 'No runs yet'} description={runs.length ? 'Change the filters to see more.' : 'Start your first run: a quick test on a small model takes a few minutes.'} action={runs.length ? undefined : <Button variant="gold" icon={<Rocket size={15} />} onClick={onNew}>New run</Button>} />
      ) : (
        <ul className="tr-runlist">
          {shown.map((r) => {
            const loss = (points[r.id] ?? []).map((p) => p.loss ?? NaN).filter((v) => Number.isFinite(v));
            const pct = runProgress(r);
            return (
              <li key={r.id}>
                <button type="button" className="tr-runrow" onClick={() => onOpen(r.id)} data-testid={`tr-run-${r.id}`}>
                  <MethodIcon method={r.method} size="md" />
                  <span className="tr-runrow__main">
                    <span className="tr-runrow__name mp-truncate">{r.name}</span>
                    <span className="tr-runrow__meta">
                      {runOrigin(r) === 'train' ? <MethodTag method={r.method} /> : <span className="mp-vtag mp-vtag--sm tr-origin"><Puzzle size={11} aria-hidden /> {ORIGIN_LABEL[runOrigin(r)]}</span>}
                      <span className="mp-truncate">{r.base_label}</span>
                      <span className="tr-muted">{formatRelativeTime(r.created_at * 1000)}</span>
                    </span>
                  </span>
                  <span className="tr-runrow__spark">{loss.length > 1 ? <Sparkline data={loss} height={34} color={isActiveRun(r) ? 'var(--tr-kind)' : 'var(--mp-series-1)'} dot={isActiveRun(r)} ariaLabel={`Loss of ${r.name}`} /> : <span className="tr-muted">–</span>}</span>
                  <span className="tr-runrow__state">
                    <JobStateTag state={r.state} size="sm" />
                    {isActiveRun(r) ? (
                      <>
                        <Meter value={pct} label={`${Math.round(pct * 100)}%`} color="var(--tr-kind)" />
                        <span className="tr-muted">{r.eta_s != null ? `${formatEta(r.eta_s)} left` : `${Math.round(pct * 100)}%`}</span>
                      </>
                    ) : (
                      <span className="tr-muted">{r.last?.loss != null ? `loss ${r.last.loss.toFixed(3)}` : ''}{r.best_eval_loss != null ? ` · test ${r.best_eval_loss.toFixed(3)}` : ''}</span>
                    )}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
