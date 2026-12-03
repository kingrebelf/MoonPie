import { useEffect, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import {
  Activity, ArrowLeft, Ban, Blend, Box, CircleStop, Copy, Cpu, Download, FileText, Flag, Gauge, GraduationCap, HardDrive, Layers, MessageSquare, Milestone, Package, Play, Puzzle, RotateCcw, ScrollText, Sparkles, Target, Timer,
  TrendingDown, Zap,
} from 'lucide-react';
import { METHOD_INFO, type TrainingCheckpoint, type TrainingExport, type TrainingInfo, type TrainingMetricPoint, type TrainingRun } from '@moonpie/shared';
import { Button, Callout, EmptyState, Spinner, Switch, Select, Textarea } from '../components/core';
import { ConfirmDialog, Dialog } from '../components/overlays';
import { ProgressRing } from '../charts/Gauges';
import { TimeSeries, type TimeSeriesSeries } from '../charts/TimeSeries';
import { formatBytes, formatRelativeTime, formatTokPerSec } from '../lib/format';
import { copyText } from '../lib/clipboard';
import { IconTile } from '../visual/IconTile';
import { SectionHeader } from '../visual/SectionHeader';
import { StatTile } from '../visual/StatTile';
import { JobStateTag } from '../visual/kinds';
import { DEFAULT_EXPORT, ORIGIN_LABEL, formatEta, formatLr, formatParams, hasData, isActiveRun, isAdapterResult, isPreference, metricSeries, runOrigin, runProgress, smooth, type TrainingHost, type TrainingSampleResult } from './model';
import { AdapterCard } from './Adapters';
import { ExportFields } from './Wizard';
import { MethodIcon } from './parts';

export interface RunDetailProps {
  host: TrainingHost | null;
  info: TrainingInfo | null;
  run: TrainingRun;
  points: TrainingMetricPoint[];
  onBack(): void;
  onChanged(run: TrainingRun): void;
  onError(message: string): void;
  /** Start a new run with the same settings (opens the wizard). */
  onRunAgain(run: TrainingRun): void;
  /** Open a registered model in chat. */
  onOpenChat?: (modelId: string) => void;
  /** Start a new run on this one (imported and mixed adapters: "Train on it"). */
  onTrainOn?: (run: TrainingRun) => void;
  /** Open the mix dialog with this adapter picked. */
  onMix?: (run: TrainingRun) => void;
  /** For tests and first paint. */
  initialLogs?: string[];
}

const EXPORT_ICON: Record<TrainingExport['kind'], typeof Box> = { adapter: Sparkles, merged: Layers, gguf: Package, adapter_gguf: Puzzle };
const EXPORT_LABEL: Record<TrainingExport['kind'], (e: TrainingExport) => string> = {
  gguf: (e) => `GGUF ${e.quant?.toUpperCase() ?? ''}`,
  merged: () => 'Merged 16-bit',
  adapter: () => 'LoRA adapter',
  adapter_gguf: (e) => `LoRA GGUF adapter ${e.quant?.toUpperCase() ?? ''}`,
};

/** One run: state and progress, the live loss chart, stat tiles, checkpoints with their samples, "try it", logs, exports. */
export function RunDetail(props: RunDetailProps) {
  const { host, info, run, points, onBack, onChanged, onError } = props;
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const active = isActiveRun(run);
  const trained = runOrigin(run) === 'train';
  const pct = runProgress(run);
  const s = useMemo(() => metricSeries(points), [points]);
  const last = points[points.length - 1] ?? run.last;
  const firstLoss = points.find((p) => p.loss != null)?.loss;
  // The end-of-training point reports 0 tok/s: show the last real measurement.
  const speed = [...points].reverse().find((p) => p.tokens_per_s != null && p.tokens_per_s > 0)?.tokens_per_s ?? (last?.tokens_per_s || null);

  const act = async (what: string, fn: () => Promise<TrainingRun>) => {
    setBusy(what);
    try {
      onChanged(await fn());
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const series: TimeSeriesSeries[] = [];
  if (hasData(s.loss)) series.push({ id: 'loss', label: 'Training loss', color: 'var(--mp-series-1)', data: smooth(s.loss, 0.5) });
  if (hasData(s.evalLoss)) series.push({ id: 'eval', label: 'Test loss', color: 'var(--mp-series-6)', data: s.evalLoss });
  const rewardSeries: TimeSeriesSeries[] = [];
  if (run.method === 'grpo') {
    if (hasData(s.reward)) rewardSeries.push({ id: 'reward', label: 'Reward (mean)', color: 'var(--mp-series-5)', data: s.reward });
    Object.entries(s.rewards).forEach(([k, v], i) => rewardSeries.push({ id: `r-${k}`, label: k, color: `var(--mp-series-${[3, 4, 7, 2, 8][i % 5]})`, data: v }));
  }
  const prefSeries: TimeSeriesSeries[] = [];
  if (isPreference(run.method)) {
    if (hasData(s.margin)) prefSeries.push({ id: 'margin', label: 'Reward margin', color: 'var(--mp-series-5)', data: s.margin });
    if (hasData(s.accuracy)) prefSeries.push({ id: 'acc', label: 'Picks the better answer', color: 'var(--mp-series-3)', data: s.accuracy });
  }

  return (
    <div className="tr-run" data-testid="tr-run">
      <div className="tr-run__head mp-decor-host">
        <Button variant="ghost" size="sm" icon={<ArrowLeft size={15} />} onClick={onBack} className="tr-run__back">
          Runs
        </Button>
        <div className="tr-run__title">
          <MethodIcon method={run.method} size="lg" variant="solid" />
          <div className="tr-grow">
            <h2>{run.name}</h2>
            <div className="tr-run__sub">
              <JobStateTag state={run.state} size="sm" />
              <span>{trained ? METHOD_INFO[run.method].label : ORIGIN_LABEL[runOrigin(run)]}</span>
              <span>on {run.base_label}</span>
              <span className="tr-muted">{formatRelativeTime(run.created_at * 1000)}</span>
            </div>
          </div>
          <div className="tr-run__actions">
            {active && (
              <Button variant="danger" size="sm" icon={<CircleStop size={15} />} loading={busy === 'cancel'} disabled={!host} onClick={() => setConfirmCancel(true)}>
                Cancel
              </Button>
            )}
            {trained && (run.state === 'failed' || run.state === 'cancelled') && (
              <Button size="sm" icon={<Play size={15} />} loading={busy === 'resume'} disabled={!host || run.checkpoints.length === 0} title={run.checkpoints.length ? 'Continue from the last checkpoint' : 'No checkpoint to resume from'} onClick={() => void act('resume', () => host!.runs.resume(run.id))}>
                Resume
              </Button>
            )}
            {(run.state === 'succeeded' || run.checkpoints.length > 0) && (
              <Button variant="gold" size="sm" icon={<Download size={15} />} disabled={!host || Boolean(run.export_job)} loading={Boolean(run.export_job)} onClick={() => setExporting(true)}>
                {run.export_job ? 'Exporting…' : 'Export'}
              </Button>
            )}
            {run.state === 'succeeded' && isAdapterResult(run) && props.onMix && (
              <Button variant="ghost" size="sm" icon={<Blend size={15} />} onClick={() => props.onMix!(run)}>
                Mix with…
              </Button>
            )}
            {trained ? (
              <Button variant="ghost" size="sm" icon={<RotateCcw size={15} />} onClick={() => props.onRunAgain(run)}>
                Run again
              </Button>
            ) : (
              run.state === 'succeeded' && props.onTrainOn && (
                <Button variant="ghost" size="sm" icon={<GraduationCap size={15} />} onClick={() => props.onTrainOn!(run)}>
                  Train on it
                </Button>
              )
            )}
          </div>
        </div>
        <div className="tr-run__progress">
          <ProgressRing value={pct} size={64} thickness={6} color="var(--tr-kind)" ariaLabel={`${Math.round(pct * 100)}% done`}>
            <b>{Math.round(pct * 100)}%</b>
          </ProgressRing>
          <div className="tr-grow">
            <div className="tr-run__bar" aria-hidden>
              <span style={{ width: `${pct * 100}%` }} />
              {run.total_steps ? run.checkpoints.map((c) => <i key={c.step} style={{ left: `${(c.step / run.total_steps!) * 100}%` }} title={`Checkpoint at step ${c.step}`} />) : null}
            </div>
            <div className="tr-run__facts">
              <span><Milestone size={13} aria-hidden /> step <b>{run.step.toLocaleString('en-US')}</b>{run.total_steps ? ` of ${run.total_steps.toLocaleString('en-US')}` : ''}</span>
              {run.epoch != null && <span><RotateCcw size={13} aria-hidden /> pass <b>{run.epoch.toFixed(2)}</b></span>}
              {active && <span><Timer size={13} aria-hidden /> <b>{formatEta(run.eta_s)}</b> left</span>}
              {!active && run.finished_at && run.started_at && <span><Timer size={13} aria-hidden /> took <b>{formatEta(run.finished_at - run.started_at)}</b></span>}
              <span><Cpu size={13} aria-hidden /> GPU <b>{run.gpus.join(' + ') || '–'}</b></span>
              {run.stage && active && <span className="tr-muted">{run.stage}</span>}
            </div>
          </div>
        </div>
        {run.error && <Callout tone="danger" title={trained ? 'The run stopped with an error' : 'It could not be brought in'}>{run.error}</Callout>}
      </div>

      {!trained && <AdapterCard run={run} />}
      {trained && (
      <>
      <div className="tr-stats">
        <StatTile label="Training loss" value={last?.loss != null ? last.loss.toFixed(3) : '–'} icon={TrendingDown} tone="violet" trend={firstLoss && last?.loss != null ? { direction: last.loss < firstLoss ? 'down' : 'up', label: `${Math.round(Math.abs(1 - last.loss / firstLoss) * 100)}% since start`, good: last.loss < firstLoss } : undefined} />
        <StatTile label="Best test loss" value={run.best_eval_loss != null ? run.best_eval_loss.toFixed(3) : '–'} icon={Target} tone="gold" sub={s.evals.length ? `${s.evals.length} tests so far` : 'No test yet'} />
        <StatTile label="Learning rate" value={formatLr(last?.learning_rate)} icon={Gauge} tone="ice" sub={run.request.hyper.scheduler.replace(/_/g, ' ')} />
        <StatTile label="Speed" value={speed != null ? formatTokPerSec(speed, false) : '–'} unit="tok/s" icon={Zap} tone="mint" sub={last?.gpu_mem_gb != null ? `${last.gpu_mem_gb.toFixed(1)} GB on the GPU` : undefined} />
        <StatTile label="Trainable" value={formatParams(run.trainable_params)} unit="params" icon={Layers} tone="orchid" sub={run.trainable_params && run.total_params ? `${((run.trainable_params / run.total_params) * 100).toFixed(2)}% of ${formatParams(run.total_params)}` : undefined} />
      </div>

      <section className="tr-card tr-chartcard" aria-labelledby={`loss-${run.id}`}>
        <SectionHeader
          id={`loss-${run.id}`}
          icon={Activity}
          tone="violet"
          size="sm"
          as="h3"
          title="Loss"
          subtitle="Lower is better. Training loss falling while test loss rises means the model is memorising: stop or use fewer passes."
        />
        {series.length ? (
          <TimeSeries series={series} times={s.times} version={points.length} height={260} smooth legend yFormat={(v) => v.toFixed(2)} ariaLabel="Training and test loss over time" />
        ) : (
          <EmptyState compact icon={Activity} tone="violet" title={run.state === 'queued' ? 'Waiting for a GPU' : 'No points yet'} description={run.state === 'queued' ? 'The run starts as soon as one is free.' : 'The first loss arrives after the model loads.'} />
        )}
        <div className="tr-minicharts">
          {hasData(s.lr) && (
            <div>
              <h4 className="tr-minichart__title">Learning rate</h4>
              <TimeSeries series={[{ id: 'lr', label: 'Learning rate', color: 'var(--mp-series-3)', data: s.lr }]} times={s.times} version={points.length} height={110} legend={false} yFormat={formatLr} ariaLabel="Learning rate over time" />
            </div>
          )}
          {hasData(s.gradNorm) && (
            <div>
              <h4 className="tr-minichart__title">Gradient size</h4>
              <TimeSeries series={[{ id: 'gn', label: 'Gradient norm', color: 'var(--mp-series-4)', data: smooth(s.gradNorm, 0.6) }]} times={s.times} version={points.length} height={110} legend={false} yFormat={(v) => v.toFixed(2)} ariaLabel="Gradient norm over time" />
            </div>
          )}
        </div>
        {rewardSeries.length > 0 && (
          <div className="tr-subchart">
            <h4 className="tr-minichart__title">Rewards (higher is better)</h4>
            <TimeSeries series={rewardSeries} times={s.times} version={points.length} height={180} legend yFormat={(v) => v.toFixed(2)} ariaLabel="GRPO rewards over time" />
          </div>
        )}
        {prefSeries.length > 0 && (
          <div className="tr-subchart">
            <h4 className="tr-minichart__title">Preferences: how clearly it prefers the better answer</h4>
            <TimeSeries series={prefSeries} times={s.times} version={points.length} height={180} legend yFormat={(v) => v.toFixed(2)} ariaLabel="Preference margin and accuracy over time" />
          </div>
        )}
      </section>

      <Checkpoints run={run} />
      </>
      )}
      <TryIt host={host} run={run} onError={onError} />

      <div className="tr-run__cols">
        <Exports run={run} onOpenChat={props.onOpenChat} />
        <Logs host={host} run={run} initial={props.initialLogs} />
      </div>

      <ConfirmDialog
        open={confirmCancel}
        onClose={() => setConfirmCancel(false)}
        title="Cancel this run?"
        description="Training stops now. Checkpoints saved so far are kept: you can resume from the last one or export it."
        confirmLabel="Cancel the run"
        danger
        onConfirm={() => {
          setConfirmCancel(false);
          void act('cancel', () => host!.runs.cancel(run.id));
        }}
      />
      {host && <ExportDialog open={exporting} host={host} info={info} run={run} onClose={() => setExporting(false)} onDone={(r) => { setExporting(false); onChanged(r); }} onError={onError} />}
    </div>
  );
}

/* ------------------------------------------------------------------ checkpoints */

function Checkpoints({ run }: { run: TrainingRun }) {
  const cps = run.checkpoints;
  const prompts = useMemo(() => [...new Set(cps.flatMap((c) => (c.samples ?? []).map((s) => s.prompt)))], [cps]);
  const [prompt, setPrompt] = useState(0);
  const [sel, setSel] = useState<number | null>(null);
  const best = cps.reduce<TrainingCheckpoint | null>((b, c) => (c.eval_loss != null && (b?.eval_loss == null || c.eval_loss < b.eval_loss) ? c : b), null);
  const max = run.total_steps ?? Math.max(1, ...cps.map((c) => c.step));
  const p = prompts[prompt];
  return (
    <section className="tr-card" aria-labelledby={`cp-${run.id}`}>
      <SectionHeader id={`cp-${run.id}`} icon={Flag} tone="gold" size="sm" as="h3" title="Checkpoints" subtitle={cps.length ? 'Each checkpoint answers the sample prompts: read across to watch the model change.' : undefined} />
      {cps.length === 0 ? (
        <p className="tr-muted">No checkpoint yet. They are saved every {run.request.hyper.save_steps || 'pass'}{run.request.hyper.save_steps ? ' steps' : ''}.</p>
      ) : (
        <>
          <div className="tr-timeline" role="list">
            <span className="tr-timeline__track" aria-hidden />
            {cps.map((c) => (
              <button
                key={c.step}
                type="button"
                role="listitem"
                className={clsx('tr-timeline__dot', best?.step === c.step && 'is-best', sel === c.step && 'is-on')}
                style={{ left: `${Math.min(100, (c.step / max) * 100)}%` }}
                onClick={() => setSel(sel === c.step ? null : c.step)}
                title={`Step ${c.step}${c.eval_loss != null ? ` · test loss ${c.eval_loss.toFixed(3)}` : ''}`}
                aria-label={`Checkpoint at step ${c.step}${best?.step === c.step ? ', the best' : ''}`}
              >
                <span className="tr-timeline__label">{c.step}</span>
              </button>
            ))}
          </div>
          {prompts.length > 0 ? (
            <>
              <div className="tr-prompttabs" role="tablist" aria-label="Sample prompt">
                {prompts.map((q, i) => (
                  <button key={q} type="button" role="tab" aria-selected={i === prompt} className={clsx('tr-chip', i === prompt && 'is-on')} onClick={() => setPrompt(i)}>
                    <MessageSquare size={12} aria-hidden /> <span className="mp-truncate">{q}</span>
                  </button>
                ))}
              </div>
              <div className="tr-evolve" data-testid="tr-evolve">
                {cps.filter((c) => sel == null || c.step === sel).map((c) => {
                  const out = c.samples?.find((x) => x.prompt === p)?.output;
                  return (
                    <article key={c.step} className={clsx('tr-evolve__card', best?.step === c.step && 'is-best')}>
                      <header>
                        <b>Step {c.step.toLocaleString('en-US')}</b>
                        {c.eval_loss != null && <span className="tr-muted">test {c.eval_loss.toFixed(3)}</span>}
                        {best?.step === c.step && <span className="tr-best">best</span>}
                      </header>
                      <p>{out ?? <em className="tr-muted">no sample</em>}</p>
                    </article>
                  );
                })}
              </div>
            </>
          ) : (
            <p className="tr-muted">This run has no sample prompts. Add some when you start a run to see its answers here.</p>
          )}
        </>
      )}
    </section>
  );
}

/* ------------------------------------------------------------------ try it */

function TryIt({ host, run, onError }: { host: TrainingHost | null; run: TrainingRun; onError: (m: string) => void }) {
  const [prompt, setPrompt] = useState(run.request.sample_prompts?.[0] ?? '');
  const [checkpoint, setCheckpoint] = useState<string>('');
  const [compare, setCompare] = useState(run.request.base.kind !== 'scratch');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<TrainingSampleResult | null>(null);
  const can = run.state === 'succeeded' || run.checkpoints.length > 0;
  const go = async () => {
    if (!host || !prompt.trim()) return;
    setBusy(true);
    try {
      setResult(await host.runs.sample(run.id, { prompts: [prompt.trim()], ...(checkpoint ? { checkpoint: Number(checkpoint) } : {}), compare_base: compare }));
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const sample = result?.samples[0];
  return (
    <section className="tr-card" aria-labelledby={`try-${run.id}`}>
      <SectionHeader id={`try-${run.id}`} icon={Sparkles} tone="orchid" size="sm" as="h3" title="Try it" subtitle="Ask the trained model something, next to the model it started from." />
      {!can ? (
        <p className="tr-muted">Available once the first checkpoint is saved.</p>
      ) : (
        <>
          <div className="tr-try">
            <Textarea rows={2} value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="Ask something it should now be good at" aria-label="Prompt" />
            <div className="tr-try__opts">
              <Select
                size="sm"
                value={checkpoint}
                onChange={setCheckpoint}
                options={[{ value: '', label: run.state === 'succeeded' ? 'Final model' : 'Latest checkpoint' }, ...run.checkpoints.map((c) => ({ value: String(c.step), label: `Checkpoint ${c.step}` }))]}
                aria-label="Which weights"
              />
              {run.request.base.kind !== 'scratch' && <Switch checked={compare} onChange={setCompare} label="Compare with the base" />}
              <Button variant="primary" size="sm" icon={<Play size={14} />} loading={busy} disabled={!prompt.trim() || !host} onClick={() => void go()}>
                Generate
              </Button>
            </div>
          </div>
          {sample && (
            <div className={clsx('tr-versus', sample.base != null && 'has-base')}>
              <div className="tr-versus__col tr-versus__col--tuned">
                <h4><Sparkles size={13} aria-hidden /> Trained{result?.checkpoint ? ` (step ${result.checkpoint})` : ''}</h4>
                <p>{sample.output}</p>
              </div>
              {sample.base != null && (
                <div className="tr-versus__col">
                  <h4><Box size={13} aria-hidden /> Base: {run.base_label}</h4>
                  <p>{sample.base}</p>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}

/* ------------------------------------------------------------------ exports and logs */

function Exports({ run, onOpenChat }: { run: TrainingRun; onOpenChat?: (id: string) => void }) {
  return (
    <section className="tr-card" aria-labelledby={`ex-${run.id}`}>
      <SectionHeader id={`ex-${run.id}`} icon={Package} tone="gold" size="sm" as="h3" title="Exports" subtitle={run.export_job ? 'Exporting now…' : undefined} />
      {run.exports.length === 0 ? (
        <p className="tr-muted">{run.state === 'succeeded' ? 'Nothing exported yet. Export makes files for llama.cpp, LM Studio or Ollama, and can add the model to chat.' : 'Exports appear here.'}</p>
      ) : (
        <ul className="tr-exports">
          {run.exports.map((e) => {
            const Icon = EXPORT_ICON[e.kind];
            return (
              <li key={e.file} className="tr-export">
                <IconTile icon={Icon} tone={e.kind === 'gguf' ? 'gold' : e.kind === 'merged' ? 'violet' : 'mint'} size="md" />
                <div className="tr-grow">
                  <b>{EXPORT_LABEL[e.kind](e)}</b>
                  <span className="tr-export__file mp-truncate" title={e.file}>{e.file}</span>
                </div>
                <span className="tr-export__size"><HardDrive size={12} aria-hidden /> {formatBytes(e.bytes)}</span>
                {e.model_id && onOpenChat && (
                  <Button size="sm" variant="primary" icon={<MessageSquare size={14} />} onClick={() => onOpenChat(e.model_id!)}>
                    Open in chat
                  </Button>
                )}
                {e.model_id && !onOpenChat && <span className="mp-vtag mp-vtag--sm">in library: {e.model_id}</span>}
                {(e as { register_error?: string }).register_error && <span className="mp-vtag mp-vtag--sm tr-export__error" title={(e as { register_error?: string }).register_error}>not added to chat</span>}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function Logs({ host, run, initial }: { host: TrainingHost | null; run: TrainingRun; initial?: string[] }) {
  const [lines, setLines] = useState<string[]>(initial ?? []);
  const [open, setOpen] = useState(isActiveRun(run));
  const box = useRef<HTMLPreElement>(null);
  const active = isActiveRun(run);
  useEffect(() => {
    if (!host || !open) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const load = () => {
      host.runs.logs(run.id).then((l) => live && setLines(l), () => undefined).finally(() => { if (live && active) timer = setTimeout(load, 4000); });
    };
    load();
    return () => { live = false; if (timer) clearTimeout(timer); };
  }, [host, run.id, open, active]);
  useEffect(() => {
    const el = box.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines]);
  return (
    <section className="tr-card" aria-labelledby={`log-${run.id}`}>
      <SectionHeader
        id={`log-${run.id}`}
        icon={ScrollText}
        tone="mint"
        size="sm"
        as="h3"
        title="Logs"
        actions={
          <>
            {open && lines.length > 0 && (
              <Button size="sm" variant="ghost" icon={<Copy size={13} />} onClick={() => void copyText(lines.join('\n'))}>Copy</Button>
            )}
            <Button size="sm" variant="ghost" icon={<FileText size={13} />} onClick={() => setOpen((o) => !o)}>{open ? 'Hide' : 'Show'}</Button>
          </>
        }
      />
      {open && (
        <pre ref={box} className="tr-logs" aria-live="off" data-testid="tr-logs">
          {lines.length ? lines.slice(-400).join('\n') : host ? <Spinner size={14} /> : 'No log lines.'}
        </pre>
      )}
    </section>
  );
}

function ExportDialog({ open, host, info, run, onClose, onDone, onError }: { open: boolean; host: TrainingHost; info: TrainingInfo | null; run: TrainingRun; onClose: () => void; onDone: (r: TrainingRun) => void; onError: (m: string) => void }) {
  const [e, setE] = useState({ ...DEFAULT_EXPORT });
  const [checkpoint, setCheckpoint] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) { setE({ ...DEFAULT_EXPORT, ...(run.request.export ?? {}) }); setCheckpoint(''); } }, [open, run.request.export]);
  const go = async () => {
    setBusy(true);
    try {
      const body = { ...e, merged: e.merged || e.gguf.length > 0, ...(checkpoint ? { checkpoint: Number(checkpoint) } : {}) };
      if (!body.adapter_gguf) delete body.register_adapter;
      if (!body.register) { delete body.model_id; delete body.label; }
      else body.model_id = (body.model_id?.trim() || run.name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 64)) || 'my-model';
      if (!body.label?.trim()) delete body.label;
      onDone(await host.runs.export(run.id, body));
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Export the model"
      description="Files appear under Exports when they are ready. GGUF conversion takes a few minutes per file."
      width={620}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="gold" icon={<Download size={15} />} loading={busy} disabled={!e.merged && !e.adapter && e.gguf.length === 0 && !e.adapter_gguf} onClick={() => void go()} data-testid="tr-export-go">Export</Button>
        </>
      }
    >
      <div className="tr-dialogbody">
        {run.checkpoints.length > 0 && (
          <Select
            value={checkpoint}
            onChange={setCheckpoint}
            options={[{ value: '', label: run.state === 'succeeded' ? 'The final weights' : 'The last checkpoint' }, ...run.checkpoints.map((c) => ({ value: String(c.step), label: `Checkpoint at step ${c.step}${c.eval_loss != null ? ` (test ${c.eval_loss.toFixed(3)})` : ''}` }))]}
            aria-label="Which weights"
          />
        )}
        <ExportFields value={e} onChange={(p) => setE((x) => ({ ...x, ...p }))} canRegister={info?.can_register ?? false} runName={run.name} scratch={run.request.base.kind === 'scratch'} lora={isAdapterResult(run)} adapterBases={info?.adapter_bases ?? []} />
        {e.register_adapter && <p className="tr-muted"><Puzzle size={12} aria-hidden /> The model you add it to loads new adapters when it restarts: Models → {e.register_adapter.base_model} → Restart to apply.</p>}
        <p className="tr-muted"><Ban size={12} aria-hidden /> The run's GPU is used while exporting; other runs wait.</p>
      </div>
    </Dialog>
  );
}

