import type { ReactNode } from 'react';
import { Activity, ArrowRight, Cpu, Database, FlaskConical, Layers, Package, Rocket } from 'lucide-react';
import { METHOD_INFO, TRAINING_METHODS, type Dataset, type TrainingInfo, type TrainingMethod, type TrainingMetricPoint, type TrainingRun } from '@moonpie/shared';
import { Button, Callout, EmptyState, Meter } from '../components/core';
import { Sparkline } from '../charts/Sparkline';
import { SectionHeader } from '../visual/SectionHeader';
import { StatTile } from '../visual/StatTile';
import { JobStateTag } from '../visual/kinds';
import { toneStyle } from '../visual/tones';
import { METHOD_GROUP_LABEL, METHOD_VISUAL, formatEta, formatsSentence, isActiveRun, runProgress, type MethodGroup } from './model';
import { MethodIcon, MethodTag } from './parts';

export interface OverviewProps {
  info: TrainingInfo | null;
  runs: TrainingRun[];
  datasets: Dataset[];
  /** Metric points of the active runs, for their mini curves. */
  points: Record<string, TrainingMetricPoint[]>;
  onStart(method: TrainingMethod): void;
  onOpenRun(id: string): void;
  onGo(tab: 'datasets' | 'runs' | 'new'): void;
}

/** GPU cards, the runs in progress with live mini loss curves, and a quick-start recipe per method. */
export function Overview({ info, runs, datasets, points, onStart, onOpenRun, onGo }: OverviewProps) {
  const active = runs.filter(isActiveRun);
  const done = runs.filter((r) => r.state === 'succeeded');
  const models = runs.reduce((n, r) => n + r.exports.filter((e) => e.kind === 'gguf').length, 0);
  const methods = info?.methods?.length ? info.methods : TRAINING_METHODS;
  const groups: MethodGroup[] = ['teach', 'align', 'build'];

  return (
    <div className="tr-overview">
      {info && !info.available && (
        <Callout tone="warn" title="Training is not set up on this server">
          {info.detail ?? 'The train worker is not installed or no GPU is free for it.'} You can still prepare datasets.
        </Callout>
      )}

      <div className="tr-stats">
        <StatTile label="Datasets" value={datasets.length} unit={datasets.length === 1 ? 'set' : 'sets'} icon={Database} tone="ice" sub={`${datasets.filter((d) => d.state === 'ready').length} ready`} onClick={() => onGo('datasets')} />
        <StatTile label="Training now" value={active.length} unit={active.length === 1 ? 'run' : 'runs'} icon={Activity} tone="mint" sub={active.length ? `${active.filter((r) => r.state === 'queued').length} waiting for a GPU` : 'All quiet'} onClick={() => onGo('runs')} />
        <StatTile label="Finished runs" value={done.length} icon={FlaskConical} tone="violet" sub={`${runs.filter((r) => r.state === 'failed').length} failed`} onClick={() => onGo('runs')} />
        <StatTile label="Models made" value={models} unit="GGUF" icon={Package} tone="gold" sub={`${runs.filter((r) => r.exports.some((e) => e.model_id)).length} in the chat library`} />
      </div>

      <section className="tr-section" aria-labelledby="tr-gpus">
        <SectionHeader id="tr-gpus" icon={Cpu} tone="mint" size="sm" as="h3" title="GPUs" subtitle={info ? `${info.gpus.filter((g) => !g.busy).length} of ${info.gpus.length} free for training` : 'Asking the server…'} />
        <div className="tr-gpus">
          {(info?.gpus ?? []).map((g) => {
            const run = active.find((r) => r.state === 'running' && r.gpus.includes(g.index));
            const used = Math.max(0, g.vram_mb - g.free_mb);
            const state = run ? 'training' : g.busy ? 'busy' : 'free';
            return (
              <div key={g.index} className={`tr-gpu tr-gpu--${state}`} data-testid={`tr-gpu-${g.index}`}>
                <div className="tr-gpu__head">
                  <span className="tr-gpu__idx">GPU {g.index}</span>
                  <span className={`tr-gpu__state tr-gpu__state--${state}`}>{state === 'training' ? 'Training' : state === 'busy' ? 'Busy' : 'Free'}</span>
                </div>
                <div className="tr-gpu__name" title={g.name}>{g.name}</div>
                <Meter value={g.vram_mb ? used / g.vram_mb : 0} size="md" label={`GPU ${g.index} memory`} color={state === 'free' ? 'var(--mp-ok)' : state === 'training' ? 'var(--tr-kind)' : 'var(--mp-gold)'} />
                <div className="tr-gpu__mem">
                  {(used / 1024).toFixed(1)} / {(g.vram_mb / 1024).toFixed(0)} GB{!g.bf16 && <span className="tr-gpu__note" title="No bfloat16 on this card: training uses fp16.">fp16</span>}
                </div>
                {run ? (
                  <button type="button" className="tr-gpu__run" onClick={() => onOpenRun(run.id)}>
                    <MethodTag method={run.method} /> <span className="mp-truncate">{run.name}</span>
                  </button>
                ) : (
                  <div className="tr-gpu__run tr-muted">{g.busy ? 'In use by other models; a run waits for it' : used > g.vram_mb * 0.25 ? 'Ready for a run (idle models make room)' : 'Ready for a run'}</div>
                )}
              </div>
            );
          })}
          {info && info.gpus.length === 0 && <p className="tr-muted">The server reported no GPUs.</p>}
        </div>
      </section>

      <section className="tr-section" aria-labelledby="tr-active">
        <SectionHeader
          id="tr-active"
          icon={Activity}
          tone="violet"
          size="sm"
          as="h3"
          title="In progress"
          subtitle={active.length ? 'Loss should go down and level off. Click a run for the full picture.' : undefined}
          actions={<Button size="sm" variant="ghost" iconRight={<ArrowRight size={14} />} onClick={() => onGo('runs')}>All runs</Button>}
        />
        {active.length === 0 ? (
          <EmptyState compact icon={Rocket} tone="violet" title="Nothing is training" description="Pick a recipe below, or start a run from a dataset." action={<Button variant="gold" icon={<Rocket size={15} />} onClick={() => onGo('new')}>New run</Button>} />
        ) : (
          <div className="tr-active">
            {active.map((r) => (
              <ActiveRunCard key={r.id} run={r} points={points[r.id] ?? []} onOpen={() => onOpenRun(r.id)} />
            ))}
          </div>
        )}
      </section>

      <section className="tr-section" aria-labelledby="tr-recipes">
        <SectionHeader id="tr-recipes" icon={Layers} tone="gold" size="sm" as="h3" title="Start from a recipe" subtitle="Each one sets sensible values; you can change everything later." />
        {groups.map((g) => {
          const list = methods.filter((m) => METHOD_VISUAL[m].group === g);
          if (!list.length) return null;
          return (
            <div key={g} className="tr-recipes__group">
              <h4 className="tr-recipes__label">{METHOD_GROUP_LABEL[g]}</h4>
              <div className="tr-recipes">
                {list.map((m) => (
                  <RecipeCard key={m} method={m} onClick={() => onStart(m)} />
                ))}
              </div>
            </div>
          );
        })}
      </section>
    </div>
  );
}

export function RecipeCard({ method, onClick, footer }: { method: TrainingMethod; onClick: () => void; footer?: ReactNode }) {
  const v = METHOD_VISUAL[method];
  return (
    <button type="button" className="tr-recipe" style={toneStyle(v.tone)} onClick={onClick} data-testid={`tr-recipe-${method}`}>
      <MethodIcon method={method} size="lg" />
      <span className="tr-recipe__text">
        <span className="tr-recipe__title">{METHOD_INFO[method].label}</span>
        <span className="tr-recipe__blurb">{METHOD_INFO[method].blurb}</span>
        <span className="tr-recipe__when">
          <b>When:</b> {v.when}
        </span>
        <span className="tr-recipe__formats">Data: {formatsSentence(method)}</span>
        {footer}
      </span>
      <ArrowRight size={16} className="tr-recipe__go" aria-hidden />
    </button>
  );
}

function ActiveRunCard({ run, points, onOpen }: { run: TrainingRun; points: TrainingMetricPoint[]; onOpen: () => void }) {
  const loss = points.map((p) => p.loss ?? NaN).filter((v) => Number.isFinite(v));
  const pct = runProgress(run);
  const last = run.last?.loss ?? loss[loss.length - 1];
  const first = loss[0];
  return (
    <button type="button" className="tr-activecard" onClick={onOpen} data-testid={`tr-active-${run.id}`}>
      <div className="tr-activecard__head">
        <MethodIcon method={run.method} size="sm" />
        <span className="tr-activecard__name mp-truncate">{run.name}</span>
        <JobStateTag state={run.state} size="sm" />
      </div>
      <div className="tr-activecard__chart">
        {loss.length > 1 ? <Sparkline data={loss} height={54} color="var(--tr-kind)" ariaLabel={`Training loss of ${run.name}`} /> : <span className="tr-muted">{run.state === 'queued' ? 'Waiting for a free GPU…' : run.stage ?? 'Starting…'}</span>}
      </div>
      <div className="tr-activecard__nums">
        <span>
          loss <b>{last != null && Number.isFinite(last) ? last.toFixed(3) : '–'}</b>
          {first != null && last != null && Number.isFinite(first) && first > 0 && <span className="tr-down"> {Math.round((1 - last / first) * 100)}% down</span>}
        </span>
        <span>
          step {run.step.toLocaleString('en-US')}
          {run.total_steps ? ` / ${run.total_steps.toLocaleString('en-US')}` : ''}
        </span>
        <span>{run.eta_s != null ? `${formatEta(run.eta_s)} left` : ''}</span>
      </div>
      <Meter value={pct} label={`${run.name}: ${Math.round(pct * 100)}%`} color="var(--tr-kind)" />
      <div className="tr-activecard__foot tr-muted">
        {run.base_label} · GPU {run.gpus.join(', ') || '–'}
      </div>
    </button>
  );
}
